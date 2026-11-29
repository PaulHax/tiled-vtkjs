import type { MemoryPool } from "../core/memoryPool";
import { resourcePolicyError, type MemoryLease } from "../core/memoryResources";
import { integerAtLeast } from "../core/numeric";
import { RASTER_GRID_SIDE, type RasterImage } from "../core/rasterImagery";
import type {
  Submission,
  SubmissionScheduler,
} from "../core/submissionScheduler";
import {
  tileContains,
  tileKey,
  tileParent,
  type TileId,
} from "../core/webMercator";

export type RasterPageOptions = {
  readonly tileSize: number;
  /** Total resident tiles, across all arrays for the layer. */
  readonly capacity: number;
  /** Optional cap on each array below the device's maximum. */
  readonly slotsPerPage?: number;
};

type Loaded = {
  readonly slot: number;
  image?: RasterImage;
  pending?: { readonly image: RasterImage; readonly upload: Submission };
};

// An address packs the page and one-based slot into an exactly represented f32.
export const RASTER_PAGE_SLOT_STRIDE = 2 ** 16;
export const MAX_ENCODED_RASTER_PAGES = 2 ** 24 / RASTER_PAGE_SLOT_STRIDE;

const createRasterPage = (
  size: number,
  capacity: number,
  pool: MemoryPool,
  submissions: SubmissionScheduler,
) => {
  const owner = pool.createOwner();
  let page:
    | {
        readonly device: GPUDevice;
        readonly texture: GPUTexture;
        readonly lease: MemoryLease;
        readonly free: Loaded[];
        readonly uploaded: Map<string, Loaded>;
        readonly bytes: number;
        readonly slots: Map<string, Loaded>;
      }
    | undefined;

  const release = () => {
    if (!page) return;
    for (const resident of page.slots.values())
      resident.pending?.upload.cancel();
    page.texture.destroy();
    page.lease.release();
    page = undefined;
  };

  const allocate = (device: GPUDevice) => {
    if (size > device.limits.maxTextureDimension2D) {
      throw new RangeError("Raster tile size exceeds the device limit");
    }
    const layers = capacity;
    const bytes = size * size * 4 * layers;
    let lease: MemoryLease;
    try {
      lease = owner.reserveRenderer(bytes);
    } catch (error) {
      if (resourcePolicyError(error)) return;
      throw error;
    }
    try {
      const texture = device.createTexture({
        label: "surface raster page",
        size: { width: size, height: size, depthOrArrayLayers: layers },
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      page = {
        device,
        texture,
        lease,
        bytes,
        free: Array.from({ length: layers }, (_, slot) => ({ slot })),
        uploaded: new Map(),
        slots: new Map(),
      };
    } catch (error) {
      lease.release();
      throw error;
    }
  };

  return {
    prepare(
      device: GPUDevice,
      images: readonly RasterImage[],
      isFallback: (key: string) => boolean,
    ) {
      if (page?.device !== device) release();
      if (!page && images.length) allocate(device);
      if (!page) return;
      const current = page;
      const wanted = new Map(
        images.map((image) => [tileKey(image.tile), image]),
      );
      for (const [key, resident] of current.slots) {
        if (wanted.has(key)) continue;
        resident.pending?.upload.cancel();
        current.slots.delete(key);
        resident.pending = undefined;
        current.free.push(resident);
      }
      // Reclaim exact cached revisions before assigning new writes.
      for (const [key, image] of wanted) {
        if (current.slots.has(key)) continue;
        const cached = current.uploaded.get(key);
        if (cached?.image !== image) continue;
        const freeIndex = current.free.indexOf(cached);
        if (freeIndex < 0) continue;
        current.free.splice(freeIndex, 1);
        current.slots.set(key, cached);
      }
      for (const [key, image] of wanted) {
        if (image.size !== size)
          throw new RangeError("Raster tile does not match the page size");
        let resident = current.slots.get(key);
        if (!resident) {
          // Evict older cached images before displacing a tile from the
          // previous draw. If an old tile must go, prefer replacing it with
          // coverage for the same region.
          let index = current.free.findIndex((slot) => !slot.image);
          if (index < 0)
            index = current.free.findIndex(
              (slot) => slot.image && !isFallback(tileKey(slot.image.tile)),
            );
          if (index < 0)
            index = current.free.findIndex(
              (slot) => slot.image && tileContains(image.tile, slot.image.tile),
            );
          if (index < 0) index = current.free.length - 1;
          if (index < 0) break;
          [resident] = current.free.splice(index, 1);
          if (!resident) break;
          current.slots.set(key, resident);
        }
        if (resident.pending?.image === image) continue;
        resident.pending?.upload.cancel();
        resident.pending = undefined;
        if (resident.image === image) continue;
        const target = resident;
        const upload = submissions.enqueue({
          bytes: image.pixels.byteLength,
          requiresPaint: !!target.image,
          run() {
            device.queue.writeTexture(
              {
                texture: current.texture,
                origin: { x: 0, y: 0, z: target.slot },
              },
              image.pixels,
              { bytesPerRow: size * 4, rowsPerImage: size },
              { width: size, height: size, depthOrArrayLayers: 1 },
            );
            if (target.image) {
              const key = tileKey(target.image.tile);
              if (current.uploaded.get(key) === target)
                current.uploaded.delete(key);
            }
            current.uploaded.set(key, target);
            target.image = image;
            target.pending = undefined;
          },
          onError() {
            target.pending = undefined;
          },
        });
        resident.pending = { image, upload };
      }
    },
    hasImage(key: string, image: RasterImage) {
      return page?.slots.get(key)?.image === image;
    },
    lookup(key: string) {
      const resident = page?.uploaded.get(key);
      return resident?.image
        ? { image: resident.image, slot: resident.slot }
        : undefined;
    },
    releaseEmpty() {
      if (!page?.slots.size) release();
    },
    texture: () => page?.texture,
    residentBytes: () => page?.bytes ?? 0,
    release,
    dispose() {
      release();
      owner.close();
    },
  };
};

export const createRasterLayer = (
  options: RasterPageOptions,
  pool: MemoryPool,
  submissions: SubmissionScheduler,
) => {
  const size = integerAtLeast("tileSize", options.tileSize, 1);
  const capacity = integerAtLeast("raster capacity", options.capacity, 1);
  const slotsPerPage = integerAtLeast(
    "raster slots per page",
    options.slotsPerPage ?? capacity,
    1,
  );
  const pageSlots = (device: GPUDevice) =>
    Math.min(
      capacity,
      slotsPerPage,
      device.limits.maxTextureArrayLayers,
      RASTER_PAGE_SLOT_STRIDE - 1,
    );
  const arrayCount = (device: GPUDevice) =>
    Math.ceil(capacity / pageSlots(device));
  let device: GPUDevice | undefined;
  let pages: ReturnType<typeof createRasterPage>[] = [];
  const assignment = new Map<string, number>();
  let wanted = new Map<string, RasterImage>();
  const fallbackPages = new Map<string, number>();
  const release = () => {
    pages.forEach((page) => page.dispose());
    assignment.clear();
    wanted.clear();
    fallbackPages.clear();
    pages = [];
    device = undefined;
  };

  return {
    arrayCount,
    prepare(nextDevice: GPUDevice, images: readonly RasterImage[]) {
      if (!images.length && !device) return;
      if (device !== nextDevice) {
        release();
        device = nextDevice;
        const slots = pageSlots(device);
        pages = Array.from({ length: arrayCount(device) }, (_, page) =>
          createRasterPage(
            size,
            Math.min(slots, capacity - page * slots),
            pool,
            submissions,
          ),
        );
      }
      const slots = pageSlots(device);
      wanted = new Map(
        images.slice(0, capacity).map((image) => [tileKey(image.tile), image]),
      );
      const bins: RasterImage[][] = pages.map(() => []);
      for (const [key, page] of assignment) {
        const image = wanted.get(key);
        if (image) bins[page]!.push(image);
        else {
          assignment.delete(key);
          fallbackPages.set(key, page);
        }
      }
      for (const [key, image] of wanted) {
        if (assignment.has(key)) continue;
        const page = pages.findIndex(
          (candidate, index) =>
            bins[index]!.length < Math.min(slots, capacity - index * slots) &&
            candidate.lookup(key)?.image === image,
        );
        if (page < 0) continue;
        bins[page]!.push(image);
        assignment.set(key, page);
      }
      let page = 0;
      for (const [key, image] of wanted) {
        if (assignment.has(key)) continue;
        while (bins[page]!.length === Math.min(slots, capacity - page * slots))
          page += 1;
        bins[page]!.push(image);
        assignment.set(key, page);
      }
      pages.forEach((page, index) =>
        page.prepare(nextDevice, bins[index]!, (key) => fallbackPages.has(key)),
      );
    },
    ready() {
      for (const [key, image] of wanted) {
        const page = assignment.get(key);
        if (page === undefined || !pages[page]?.hasImage(key, image))
          return false;
      }
      return true;
    },
    retireUnused() {
      if (!fallbackPages.size) return;
      fallbackPages.clear();
      for (const page of pages) page.releaseEmpty();
    },
    sample(tile: TileId, column: number, row: number) {
      const cell = {
        z: tile.z + Math.log2(RASTER_GRID_SIDE),
        x: tile.x * RASTER_GRID_SIDE + column,
        y: tile.y * RASTER_GRID_SIDE + row,
      };
      for (
        let ancestor: TileId | undefined = cell;
        ancestor;
        ancestor = tileParent(ancestor)
      ) {
        const key = tileKey(ancestor);
        const assigned = assignment.get(key);
        let page = assigned ?? -1;
        let resident = pages[page]?.lookup(key);
        if (!resident) {
          page = fallbackPages.get(key) ?? -1;
          resident = pages[page]?.lookup(key);
        }
        if (!resident) continue;
        const scale = 2 ** (ancestor.z - tile.z);
        return {
          address: page * RASTER_PAGE_SLOT_STRIDE + resident.slot + 1,
          tile: resident.image.tile,
          scale,
          u: tile.x * scale - ancestor.x,
          v: tile.y * scale - ancestor.y,
        };
      }
      return undefined;
    },
    textures: () =>
      pages.flatMap((page, array) => {
        const texture = page.texture();
        return texture ? [{ array, texture }] : [];
      }),
    residentBytes: () =>
      pages.reduce((total, page) => total + page.residentBytes(), 0),
    release,
  };
};

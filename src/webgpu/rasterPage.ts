import { indexCoverageDescendants } from "../core/coverage";
import type { MemoryPool } from "../core/memoryPool";
import {
  resourcePolicyError,
  type MemoryLease,
  type MemoryOwner,
} from "../core/memoryResources";
import { integerAtLeast } from "../core/numeric";
import { RASTER_GRID_SIDE, type RasterImage } from "../core/rasterImagery";
import type {
  Submission,
  SubmissionScheduler,
} from "../core/submissionScheduler";
import {
  tileAncestorKeys,
  tileContains,
  tileKey,
  tileParent,
  type TileId,
} from "../core/webMercator";
import {
  generateRasterMipmaps,
  rasterMipCount,
  rasterTileBytes,
} from "./rasterMipmaps";

export type RasterPageOptions = {
  readonly tileSize: number;
  /** Total resident tiles, across all arrays for the layer. */
  readonly capacity: number;
  /** Optional cap on each array below the device's maximum. */
  readonly slotsPerPage?: number;
};

export type RasterCell = {
  readonly image: RasterImage;
  readonly cell: TileId;
  readonly address: number;
};

export type FineRasterSample = {
  readonly image: RasterImage;
  readonly address: number;
};

export type RasterPatchCells = {
  readonly patch: string;
  readonly cells: readonly RasterCell[];
};
type ProtectedCell = {
  readonly tile: TileId;
  readonly minimumZoom: number;
  readonly baseCell: TileId;
  readonly previousBaseCell: TileId;
};
type Coverage = {
  readonly byRegion: ReadonlyMap<string, readonly ProtectedCell[]>;
  readonly byImage: ReadonlyMap<RasterImage, readonly ProtectedCell[]>;
};
const noCoverage: Coverage = { byRegion: new Map(), byImage: new Map() };

const GRID_DEPTH = Math.log2(RASTER_GRID_SIDE);
const atMostZoom = (tile: TileId, z: number): TileId => {
  if (tile.z <= z) return tile;
  const ratio = 2 ** (tile.z - z);
  return { z, x: Math.floor(tile.x / ratio), y: Math.floor(tile.y / ratio) };
};

export const rasterCell = (
  tile: TileId,
  column: number,
  row: number,
): TileId => ({
  z: tile.z + GRID_DEPTH,
  x: tile.x * RASTER_GRID_SIDE + column,
  y: tile.y * RASTER_GRID_SIDE + row,
});

type Loaded = {
  readonly slot: number;
  image?: RasterImage;
  warm?: WeakRef<RasterImage>;
  key?: string;
  pending?: { readonly image: RasterImage; readonly upload: Submission };
};

const loadedImage = (resident: Loaded) =>
  resident.image ?? resident.warm?.deref();

// An address packs the page, edge flag and one-based slot into an exact f32.
export const RASTER_PAGE_SLOT_STRIDE = 2 ** 16;
export const RASTER_EDGE_FLAG = RASTER_PAGE_SLOT_STRIDE / 2;
export const MAX_ENCODED_RASTER_PAGES = 2 ** 24 / RASTER_PAGE_SLOT_STRIDE;

const createRasterPage = (
  size: number,
  capacity: number,
  owner: MemoryOwner,
  submissions: SubmissionScheduler,
) => {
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
    const bytes = rasterTileBytes(size) * layers;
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
        mipLevelCount: rasterMipCount(size),
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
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
    retain(
      device: GPUDevice,
      wanted: ReadonlyMap<string, RasterImage>,
      canReplace: (current: RasterImage, next: RasterImage) => boolean,
    ) {
      if (page?.device !== device) release();
      if (!page) return;
      for (const [key, resident] of page.slots) {
        const image = wanted.get(key);
        if (image && (!resident.image || canReplace(resident.image, image)))
          continue;
        resident.pending?.upload.cancel();
        resident.pending = undefined;
        page.slots.delete(key);
        page.free.push(resident);
      }
    },
    slotFor(
      key: string,
      image: RasterImage,
      canReplace: (current: RasterImage, next: RasterImage) => boolean,
    ) {
      const existing = page?.slots.get(key);
      if (existing) return { rank: 0, slot: existing };
      if (!page) return { rank: 3, slot: undefined };
      const cached = page.uploaded.get(key);
      if (cached && loadedImage(cached) === image && page.free.includes(cached))
        return { rank: 0, slot: cached };
      const empty = page.free.find((slot) => !slot.key);
      if (empty) return { rank: 1, slot: empty };
      const replace = page.free.find((slot) => {
        const previous = loadedImage(slot);
        return !previous || canReplace(previous, image);
      });
      return replace ? { rank: 2, slot: replace } : undefined;
    },
    stage(
      device: GPUDevice,
      key: string,
      image: RasterImage,
      slot: Loaded | undefined,
    ) {
      if (image.size !== size)
        throw new RangeError("Raster tile does not match the page size");
      if (!page) allocate(device);
      if (!page) return false;
      const current = page;
      const target = slot ?? current.free[0];
      if (!target) return false;
      if (!current.slots.has(key)) {
        current.free.splice(current.free.indexOf(target), 1);
        current.slots.set(key, target);
      }
      if (target.pending?.image === image) return true;
      target.pending?.upload.cancel();
      target.pending = undefined;
      if (loadedImage(target) === image) {
        target.image = image;
        target.warm = undefined;
        return true;
      }
      const upload = submissions.enqueue({
        bytes: image.pixels.byteLength,
        requiresPaint: !!target.key,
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
          generateRasterMipmaps(device, current.texture, target.slot);
          if (target.key && current.uploaded.get(target.key) === target)
            current.uploaded.delete(target.key);
          current.uploaded.set(key, target);
          target.key = key;
          target.image = image;
          target.warm = undefined;
          target.pending = undefined;
        },
        onError() {
          target.pending = undefined;
        },
      });
      target.pending = { image, upload };
      return true;
    },
    holds: (key: string) => page?.slots.has(key) ?? false,
    lookup(key: string) {
      const resident = page?.uploaded.get(key);
      const image = resident && loadedImage(resident);
      return image ? { image, slot: resident.slot } : undefined;
    },
    demote(key: string) {
      const resident = page?.uploaded.get(key);
      if (!resident?.image || page?.slots.has(key)) return;
      // Let the decoded raster cache own the pixels while this slot is idle.
      resident.warm = new WeakRef(resident.image);
      resident.image = undefined;
    },
    occupied: () => Boolean(page?.slots.size),
    texture: () => page?.texture,
    residentBytes: () => page?.bytes ?? 0,
    release,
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
      RASTER_EDGE_FLAG - 1,
    );
  const arrayCount = (device: GPUDevice) =>
    Math.ceil(capacity / pageSlots(device));
  let device: GPUDevice | undefined;
  let pages: ReturnType<typeof createRasterPage>[] = [];
  let owner: MemoryOwner | undefined;
  const assignment = new Map<string, number>();
  const fallbackPages = new Map<string, number>();
  let drawnPatches: readonly RasterPatchCells[] = [];
  let coverageForFrame = () => noCoverage;
  const release = () => {
    pages.forEach((page) => page.release());
    owner?.close();
    owner = undefined;
    assignment.clear();
    fallbackPages.clear();
    drawnPatches = [];
    sampledBindings.clear();
    patchSamples = new WeakMap();
    coverageForFrame = () => noCoverage;
    pages = [];
    device = undefined;
  };

  const lookup = (key: string, useFallback: boolean) => {
    let page = assignment.get(key) ?? -1;
    let resident = pages[page]?.lookup(key);
    if (!resident && useFallback) {
      page = fallbackPages.get(key) ?? -1;
      resident = pages[page]?.lookup(key);
    }
    return resident && { resident, page };
  };

  const sampleCell = (cell: TileId, useFallback: boolean) => {
    for (let tile: TileId | undefined = cell; tile; tile = tileParent(tile)) {
      const key = tileKey(tile);
      const selected = lookup(key, useFallback);
      if (selected) return { tile, ...selected };
    }
    return undefined;
  };

  type AtlasBinding = { image: RasterImage; address: number };
  type CellSample = ReturnType<ReturnType<typeof createCellSampler>>;
  let sampledBindings = new Map<string, AtlasBinding>();
  let patchSamples = new WeakMap<TileId, (CellSample | null)[]>();
  const createCellSampler = () => {
    type Selection = NonNullable<ReturnType<typeof sampleCell>>;
    const ancestors = new Map<string, Selection | null>();
    const nearestAncestor = (cell: TileId): Selection | null => {
      const parent = tileParent(cell);
      if (!parent) return null;
      const key = tileKey(parent);
      const cached = ancestors.get(key);
      if (cached !== undefined) return cached;
      const exact = lookup(key, true);
      const selected = exact
        ? { tile: parent, ...exact }
        : nearestAncestor(parent);
      ancestors.set(key, selected);
      return selected;
    };

    return (tile: TileId, cell: TileId) => {
      const exact = lookup(tileKey(cell), true);
      const selected = exact ? { tile: cell, ...exact } : nearestAncestor(cell);
      if (!selected) return undefined;
      const { tile: ancestor, resident, page } = selected;
      const scale = 2 ** (ancestor.z - tile.z);
      return {
        address: page * RASTER_PAGE_SLOT_STRIDE + resident.slot + 1,
        tile: resident.image.tile,
        image: resident.image,
        cell,
        scale,
        u: tile.x * scale - ancestor.x,
        v: tile.y * scale - ancestor.y,
      };
    };
  };

  return {
    arrayCount,
    prepare(
      nextDevice: GPUDevice,
      images: readonly RasterImage[],
      patches: readonly TileId[],
      targets: readonly TileId[],
      visiblePrevious: (patch: string, cell: TileId) => boolean,
      fineAlreadyAdmitted: boolean,
    ) {
      if (!images.length && !device) return;
      if (device !== nextDevice) {
        release();
        device = nextDevice;
        const slots = pageSlots(device);
        const layerMemory = pool.createOwner({
          reclaim(domain, deficit) {
            if (domain !== "renderer") return;
            const visible = new Set(fallbackPages.values());
            for (const [index, page] of pages.entries()) {
              if (deficit() <= 0) break;
              if (!page.occupied() && !visible.has(index)) page.release();
            }
          },
        });
        owner = layerMemory;
        pages = Array.from({ length: arrayCount(device) }, (_, page) =>
          createRasterPage(
            size,
            Math.min(slots, capacity - page * slots),
            layerMemory,
            submissions,
          ),
        );
      }
      const wanted = new Map(
        images.slice(0, capacity).map((image) => [tileKey(image.tile), image]),
      );
      let protection: Coverage | undefined;
      const coverage = () => {
        if (!wanted.size && !targets.length) return noCoverage;
        if (protection) return protection;
        const visible = new Map(patches.map((tile) => [tileKey(tile), tile.z]));
        const descendants = indexCoverageDescendants(patches, tileAncestorKeys);
        const ideal = new Map(targets.map((tile) => [tileKey(tile), tile.z]));
        const byRegion = new Map<string, ProtectedCell[]>();
        const byImage = new Map<RasterImage, ProtectedCell[]>();
        for (const { patch, cells } of drawnPatches) {
          const oldZoom = Number(patch.split("/", 1)[0]);
          for (const { image, cell: tile } of cells) {
            if (!visiblePrevious(patch, tile)) continue;
            const key = tileKey(tile);
            let region = visible.has(key) ? key : undefined;
            let goal = ideal.get(key);
            for (const ancestor of tileAncestorKeys(tile)) {
              if (!region && visible.has(ancestor)) region = ancestor;
              goal ??= ideal.get(ancestor);
              if (region && goal !== undefined) break;
            }
            if (!region && !descendants.has(key)) continue;
            const cell = {
              tile,
              minimumZoom: Math.min(image.tile.z, goal ?? image.tile.z),
              baseCell: region
                ? atMostZoom(tile, visible.get(region)! + GRID_DEPTH)
                : tile,
              previousBaseCell: atMostZoom(tile, oldZoom + GRID_DEPTH),
            };
            if (region) {
              const cells = byRegion.get(region);
              if (cells) cells.push(cell);
              else byRegion.set(region, [cell]);
            }
            const group = byImage.get(image);
            if (group) group.push(cell);
            else byImage.set(image, [cell]);
          }
        }
        protection = { byRegion, byImage };
        return protection;
      };
      coverageForFrame = coverage;
      const canReplace = (oldImage: RasterImage, next: RasterImage) =>
        tileKey(oldImage.tile) === tileKey(next.tile) ||
        (coverage()
          .byImage.get(oldImage)
          ?.every(({ tile, previousBaseCell, minimumZoom }) => {
            if (next.tile.z >= minimumZoom && tileContains(next.tile, tile))
              return true;
            const covering = sampleCell(
              fineAlreadyAdmitted ? tile : previousBaseCell,
              false,
            );
            return (
              covering !== undefined &&
              covering.resident.image !== oldImage &&
              covering.tile.z >= minimumZoom
            );
          }) ??
          true);

      for (const [key, page] of fallbackPages)
        if (!pages[page]?.lookup(key)) fallbackPages.delete(key);
      for (const [key, page] of assignment) {
        if (wanted.has(key)) continue;
        assignment.delete(key);
        if (pages[page]?.lookup(key)) fallbackPages.set(key, page);
      }
      for (const page of pages) page.retain(nextDevice, wanted, canReplace);
      for (const [key, page] of assignment)
        if (!pages[page]?.holds(key)) assignment.delete(key);
      for (const [key, image] of wanted) {
        const assigned = assignment.get(key);
        const candidates =
          assigned === undefined
            ? pages.map((page, index) => ({
                index,
                position: page.slotFor(key, image, canReplace),
              }))
            : [
                {
                  index: assigned,
                  position: pages[assigned]?.slotFor(key, image, canReplace),
                },
              ];
        candidates.sort(
          (a, b) =>
            (a.position?.rank ?? Infinity) - (b.position?.rank ?? Infinity),
        );
        for (const { index, position } of candidates) {
          if (!position) break;
          if (pages[index]!.stage(nextDevice, key, image, position.slot)) {
            assignment.set(key, index);
            break;
          }
        }
      }
    },
    presented(patches: readonly RasterPatchCells[]) {
      drawnPatches = patches;
    },
    preserves(tile: TileId, allowFine: () => boolean) {
      return (
        coverageForFrame()
          .byRegion.get(tileKey(tile))
          ?.every(
            ({ tile: cell, baseCell, minimumZoom }) =>
              (sampleCell(baseCell, true)?.tile.z ?? -1) >= minimumZoom ||
              ((sampleCell(cell, true)?.tile.z ?? -1) >= minimumZoom &&
                allowFine()),
          ) ?? true
      );
    },
    retireUnused(allowFine: () => boolean) {
      for (const [key, page] of fallbackPages) {
        const image = pages[page]?.lookup(key)?.image;
        const cells = image && coverageForFrame().byImage.get(image);
        const covered =
          cells?.every(
            ({ tile: cell, baseCell, minimumZoom }) =>
              (sampleCell(baseCell, false)?.tile.z ?? -1) >= minimumZoom ||
              ((sampleCell(cell, false)?.tile.z ?? -1) >= minimumZoom &&
                allowFine()),
          ) ?? true;
        if (covered) {
          fallbackPages.delete(key);
          pages[page]?.demote(key);
        }
      }
    },
    fineSamples(patches: readonly TileId[]) {
      let regions: Set<string> | undefined;
      const minimumZoom =
        patches.reduce((zoom, tile) => Math.min(zoom, tile.z), Infinity) +
        GRID_DEPTH;
      let byCell: Map<string, FineRasterSample[]> | undefined;
      if (!patches.length) return;
      function* keys() {
        yield* assignment.keys();
        for (const key of fallbackPages.keys())
          if (!assignment.has(key)) yield key;
      }
      for (const key of keys()) {
        const selected = lookup(key, true);
        if (!selected) continue;
        const { resident, page } = selected;
        const { tile } = resident.image;
        if (tile.z <= minimumZoom) continue;
        regions ??= new Set(patches.map(tileKey));
        // A drawn cut partitions the surface, so a finer image belongs to at
        // most one base cell across the displayed patches.
        let region = tileParent(tile);
        let parent = region && tileParent(region);
        let patch = parent && tileParent(parent);
        while (patch && region && parent) {
          if (regions.has(tileKey(patch))) {
            const cell = tileKey(region);
            const sample = {
              image: resident.image,
              address: page * RASTER_PAGE_SLOT_STRIDE + resident.slot + 1,
            };
            byCell ??= new Map();
            const samples = byCell.get(cell);
            if (samples) samples.push(sample);
            else byCell.set(cell, [sample]);
            break;
          }
          region = parent;
          parent = patch;
          patch = tileParent(patch);
        }
      }
      return byCell;
    },
    sampler() {
      // A cached UV transform remains valid only while its source image and
      // encoded texture address are still available, including fallback pages.
      const next = new Map<string, AtlasBinding>();
      let changed = false;
      for (const key of new Set([
        ...assignment.keys(),
        ...fallbackPages.keys(),
      ])) {
        const bound = lookup(key, true);
        if (!bound) continue;
        const image = bound.resident.image;
        const address =
          bound.page * RASTER_PAGE_SLOT_STRIDE + bound.resident.slot + 1;
        const old = sampledBindings.get(key);
        if (!old || old.image !== image || old.address !== address)
          changed = true;
        next.set(key, { image, address });
      }
      if (changed || next.size !== sampledBindings.size)
        patchSamples = new WeakMap();
      sampledBindings = next;
      const resolve = createCellSampler();
      return (tile: TileId, cell: TileId) => {
        let grid = patchSamples.get(tile);
        if (!grid) {
          grid = [];
          patchSamples.set(tile, grid);
        }
        const i =
          (cell.y % RASTER_GRID_SIDE) * RASTER_GRID_SIDE +
          (cell.x % RASTER_GRID_SIDE);
        const cached = grid[i];
        if (cached !== undefined) return cached ?? undefined;
        const selected = resolve(tile, cell);
        grid[i] = selected ?? null;
        return selected;
      };
    },
    textures: () => {
      const visible = new Set(fallbackPages.values());
      return pages.flatMap((page, array) => {
        const texture = page.texture();
        return texture && (page.occupied() || visible.has(array))
          ? [{ array, texture }]
          : [];
      });
    },
    residentBytes: () =>
      pages.reduce((total, page) => total + page.residentBytes(), 0),
    release,
  };
};

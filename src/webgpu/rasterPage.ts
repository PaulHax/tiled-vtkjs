import type { MemoryPool } from "../core/memoryPool";
import { resourcePolicyError, type MemoryLease } from "../core/memoryResources";
import { integerAtLeast } from "../core/numeric";
import { RASTER_GRID_SIDE, type RasterImage } from "../core/rasterImagery";
import type {
  Submission,
  SubmissionScheduler,
} from "../core/submissionScheduler";
import { tileKey, tileParent, type TileId } from "../core/webMercator";

export type RasterPageOptions = {
  readonly tileSize: number;
  readonly capacity: number;
};

type Loaded = {
  readonly image: RasterImage;
  readonly slot: number;
  pending?: Submission;
  ready: boolean;
};

export const createRasterPage = (
  options: RasterPageOptions,
  pool: MemoryPool,
  submissions: SubmissionScheduler,
) => {
  const size = integerAtLeast("tileSize", options.tileSize, 1);
  const capacity = integerAtLeast("raster capacity", options.capacity, 1);
  const owner = pool.createOwner();
  let page:
    | {
        readonly device: GPUDevice;
        readonly texture: GPUTexture;
        readonly lease: MemoryLease;
        readonly free: number[];
        readonly bytes: number;
        readonly slots: Map<string, Loaded>;
      }
    | undefined;

  const release = () => {
    if (!page) return;
    for (const resident of page.slots.values()) resident.pending?.cancel();
    page.texture.destroy();
    page.lease.release();
    page = undefined;
  };

  const allocate = (device: GPUDevice) => {
    if (size > device.limits.maxTextureDimension2D) {
      throw new RangeError("Raster tile size exceeds the device limit");
    }
    const layers = Math.min(capacity, device.limits.maxTextureArrayLayers);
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
        free: Array.from({ length: layers }, (_, i) => layers - i - 1),
        slots: new Map(),
      };
    } catch (error) {
      lease.release();
      throw error;
    }
  };

  return {
    prepare(device: GPUDevice, images: readonly RasterImage[]) {
      if (page?.device !== device) release();
      if (!images.length) {
        release();
        return;
      }
      if (!page) allocate(device);
      if (!page) return;
      const current = page;
      const wanted = new Map(
        images
          .slice(0, current.texture.depthOrArrayLayers)
          .map((image) => [tileKey(image.tile), image]),
      );
      for (const [key, resident] of current.slots) {
        if (wanted.get(key) === resident.image) continue;
        resident.pending?.cancel();
        current.slots.delete(key);
        current.free.push(resident.slot);
      }
      for (const [key, image] of wanted) {
        if (current.slots.has(key)) continue;
        if (image.size !== size)
          throw new RangeError("Raster tile does not match the page size");
        const slot = current.free.pop();
        if (slot === undefined) break;
        const resident: Loaded = { image, slot, ready: false };
        current.slots.set(key, resident);
        resident.pending = submissions.enqueue({
          bytes: image.pixels.byteLength,
          run() {
            device.queue.writeTexture(
              { texture: current.texture, origin: { x: 0, y: 0, z: slot } },
              image.pixels,
              { bytesPerRow: size * 4, rowsPerImage: size },
              { width: size, height: size, depthOrArrayLayers: 1 },
            );
            resident.ready = true;
            resident.pending = undefined;
          },
        });
      }
    },
    sample(tile: TileId, column: number, row: number) {
      if (!page) return undefined;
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
        const resident = page.slots.get(tileKey(ancestor));
        if (!resident?.ready) continue;
        const scale = 2 ** (ancestor.z - tile.z);
        return {
          slot: resident.slot,
          tile: resident.image.tile,
          scale,
          u: tile.x * scale - ancestor.x,
          v: tile.y * scale - ancestor.y,
        };
      }
      return undefined;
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

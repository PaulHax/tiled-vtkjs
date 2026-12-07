import type { RasterImage } from "../rasterImagery";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import { tileKey, tileParent, type TileId } from "../../core/webMercator";
import {
  encodeRasterMipmaps,
  rasterMipCount,
  rasterTileBytes,
} from "../../webgpu/rasterMipmaps";

export type RasterPageOptions = {
  readonly tileSize: number;
  readonly capacity?: number;
  readonly slotsPerPage?: number;
};

export const MAX_RASTER_PAGES = 4;
export const RASTER_PAGE_SLOT_STRIDE = 256;

type ImageBinding = {
  readonly image: RasterImage;
  readonly page: number;
  readonly slot: number;
  used: number;
};

type TilePage = {
  readonly texture: GPUTexture;
  readonly free: number[];
  readonly key: string;
  readonly bytes: number;
};

let nextRasterCache = 0;

export const createRasterPages = (
  device: GPUDevice,
  resources: ResourcePipeline,
  options: readonly RasterPageOptions[],
) => {
  const empty = device.createTexture({
    size: [1, 1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING,
    label: "empty surface raster page",
  });
  let encoder: GPUCommandEncoder | undefined;
  let bytes = 4;
  const cachePrefix = "surface-raster:" + nextRasterCache++ + ":";
  const layers = options.map(
    ({ tileSize, capacity = 256, slotsPerPage = 64 }, layer) => {
      const slots = Math.max(
        1,
        Math.min(
          slotsPerPage,
          device.limits.maxTextureArrayLayers,
          RASTER_PAGE_SLOT_STRIDE,
        ),
      );
      const limit = Math.min(MAX_RASTER_PAGES * slots, capacity);
      const pages: (TilePage | undefined)[] = Array.from({
        length: Math.ceil(limit / slots),
      });
      const images = new Map<RasterImage, ImageBinding>();
      const pending = new Map<RasterImage, () => void>();
      let demand: readonly RasterImage[] = [];
      const available = new Map<string, ImageBinding>();
      let dirty = false;
      let blocked = false;
      let pinned = new Set<RasterImage>();

      const reusableSlots = (frame: number): number => {
        let count = 0;
        for (const [index, page] of pages.entries())
          count += page?.free.length ?? Math.min(slots, limit - index * slots);
        for (const binding of images.values())
          if (binding.used < frame - 1 && !pinned.has(binding.image))
            count += 1;
        return count;
      };

      const allocate = (frame: number) => {
        const index = pages.indexOf(undefined);
        if (index < 0) return -1;
        const depth = Math.min(slots, limit - index * slots);
        const texture = device.createTexture({
          size: [tileSize, tileSize, depth],
          mipLevelCount: rasterMipCount(tileSize),
          format: "rgba8unorm",
          usage:
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.RENDER_ATTACHMENT,
          label: "surface raster page",
        });
        const page: TilePage = {
          texture,
          free: Array.from({ length: depth }, (_, i) => depth - 1 - i),
          key: cachePrefix + layer + ":" + index,
          bytes: depth * rasterTileBytes(tileSize),
        };
        bytes += page.bytes;
        pages[index] = page;
        resources.cache.add(page.key, page.bytes, 0, frame, () => {
          if (pages[index] !== page) return;
          pages[index] = undefined;
          for (const [image, binding] of images)
            if (binding.page === index) images.delete(image);
          bytes -= page.bytes;
          dirty = true;
          // The active frame's bind group may still include this unused page.
          const destroy = () => page.texture.destroy();
          void device.queue.onSubmittedWorkDone().then(destroy, destroy);
          resources.invalidate();
        });
        return index;
      };

      const insert = (image: RasterImage, frame: number) => {
        let page = pages.findIndex((item) => Boolean(item?.free.length));
        if (page < 0) page = allocate(frame);
        if (page < 0) {
          let oldest: ImageBinding | undefined;
          for (const binding of images.values()) {
            if (binding.used >= frame - 1 || pinned.has(binding.image))
              continue;
            if (
              !oldest ||
              binding.used < oldest.used ||
              (binding.used === oldest.used &&
                binding.image.tile.z > oldest.image.tile.z)
            )
              oldest = binding;
          }
          if (!oldest) {
            blocked = true;
            return;
          }
          images.delete(oldest.image);
          page = oldest.page;
          pages[page]!.free.push(oldest.slot);
        }
        const target = pages[page]!;
        const slot = target.free.pop()!;
        device.queue.writeTexture(
          { texture: target.texture, origin: [0, 0, slot] },
          image.pixels as Uint8Array<ArrayBuffer>,
          { bytesPerRow: tileSize * 4 },
          [tileSize, tileSize, 1],
        );
        if (target.texture.mipLevelCount > 1) {
          encoder ??= device.createCommandEncoder({
            label: "surface raster mipmaps",
          });
          encodeRasterMipmaps(device, target.texture, slot, encoder);
        }
        images.set(image, { image, page, slot, used: frame });
        dirty = true;
      };

      return {
        prepare(next: readonly RasterImage[]) {
          if (
            demand.length !== next.length ||
            next.some((image, index) => image !== demand[index])
          ) {
            pinned = new Set(next.filter(({ tile }) => tile.z <= 2));
            dirty = true;
          }
          demand = next;
          const wanted = new Set(next);
          for (const [image, cancel] of pending) {
            if (wanted.has(image)) continue;
            cancel();
            pending.delete(image);
          }
          blocked = false;
          let room = reusableSlots(resources.frame) - pending.size;
          for (const image of next) {
            if (
              image.size !== tileSize ||
              images.has(image) ||
              pending.has(image)
            )
              continue;
            if (room <= 0) {
              blocked = true;
              continue;
            }
            room -= 1;
            const cancel = resources.uploads.enqueue({
              priority: () => 1 / (2 + image.tile.z),
              run() {
                pending.delete(image);
                insert(image, resources.frame);
              },
            });
            pending.set(image, cancel);
          }
        },
        commit() {
          if (!dirty) return;
          dirty = false;
          available.clear();
          for (const image of demand) {
            const binding = images.get(image);
            if (binding) available.set(tileKey(image.tile), binding);
          }
        },
        finish(frame: number) {
          // A previously drawn slot becomes reusable on the next frame after
          // the current draw no longer retains it.
          if (blocked && reusableSlots(frame + 1) > pending.size)
            resources.invalidate();
        },
        bind(tile: TileId) {
          for (let it: TileId | undefined = tile; it; it = tileParent(it)) {
            const binding = available.get(tileKey(it));
            if (binding) return binding;
          }
        },
        retain(binding: ImageBinding | undefined, frame: number) {
          if (!binding || images.get(binding.image) !== binding) return false;
          binding.used = frame;
          const page = pages[binding.page];
          if (page) resources.cache.markUsed(page.key, frame);
          return true;
        },
        textures: () =>
          Array.from(
            { length: MAX_RASTER_PAGES },
            (_, i) => pages[i]?.texture ?? empty,
          ),
        dispose() {
          for (const cancel of pending.values()) cancel();
          for (const page of pages) {
            if (!page) continue;
            resources.cache.remove(page.key);
            bytes -= page.bytes;
            page.texture.destroy();
          }
          pages.fill(undefined);
        },
      };
    },
  );

  return {
    layers,
    submit() {
      if (!encoder) return;
      device.queue.submit([encoder.finish()]);
      encoder = undefined;
    },
    bytes: () => bytes,
    dispose() {
      for (const layer of layers) layer.dispose();
      empty.destroy();
    },
  };
};

export type RasterTexturePages = ReturnType<typeof createRasterPages>;
export type RasterBinding = ImageBinding;

export const rasterTransform = (
  tile: TileId,
  binding: RasterBinding | undefined,
) => {
  if (!binding) return [0, 0, 0, 0] as const;
  const { page, slot, image } = binding;
  const scale = 2 ** (image.tile.z - tile.z);
  return [
    tile.x * scale - image.tile.x,
    tile.y * scale - image.tile.y,
    scale,
    page * RASTER_PAGE_SLOT_STRIDE + slot + 1,
  ] as const;
};

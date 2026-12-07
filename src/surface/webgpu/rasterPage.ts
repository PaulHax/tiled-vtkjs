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
};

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
  const layers = options.map(
    ({ tileSize, capacity = 256, slotsPerPage = 64 }) => {
      const slots = Math.max(
        1,
        Math.min(
          slotsPerPage,
          device.limits.maxTextureArrayLayers,
          RASTER_PAGE_SLOT_STRIDE,
        ),
      );
      const limit = Math.min(MAX_RASTER_PAGES * slots, capacity);
      const pages: TilePage[] = [];
      const images = new Map<RasterImage, ImageBinding>();
      const pending = new Map<RasterImage, () => void>();
      let demand: readonly RasterImage[] = [];
      const available = new Map<string, ImageBinding>();
      let dirty = false;
      let pinned = new Set<RasterImage>();

      const allocate = () => {
        const depth = Math.min(slots, limit - pages.length * slots);
        if (depth <= 0) return;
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
        bytes += depth * rasterTileBytes(tileSize);
        const page = {
          texture,
          free: Array.from({ length: depth }, (_, i) => depth - 1 - i),
        };
        pages.push(page);
        return page;
      };

      const insert = (image: RasterImage, frame: number) => {
        let page = pages.findIndex((page) => page.free.length > 0);
        if (page < 0 && allocate()) page = pages.length - 1;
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
          if (!oldest) return;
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
        prepare(next: readonly RasterImage[], frame: number) {
          if (demand !== next) {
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
          for (const image of next) {
            if (
              image.size !== tileSize ||
              images.has(image) ||
              pending.has(image)
            )
              continue;
            const cancel = resources.uploads.enqueue({
              priority: () => 1 / (2 + image.tile.z),
              run() {
                pending.delete(image);
                insert(image, frame);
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
        bind(tile: TileId) {
          for (let it: TileId | undefined = tile; it; it = tileParent(it)) {
            const binding = available.get(tileKey(it));
            if (binding) return binding;
          }
        },
        retain(binding: ImageBinding | undefined, frame: number) {
          if (!binding || images.get(binding.image) !== binding) return false;
          binding.used = frame;
          return true;
        },
        textures: () =>
          Array.from(
            { length: MAX_RASTER_PAGES },
            (_, i) => pages[i]?.texture ?? empty,
          ),
        dispose() {
          for (const cancel of pending.values()) cancel();
          for (const { texture } of pages) texture.destroy();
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

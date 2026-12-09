import {
  MAX_RASTER_PAGES,
  RESERVED_SURFACE_TEXTURE_SLOTS,
  SURFACE_TEXTURE_SLOTS,
} from "../../webgpu/surfaceTextureSlots";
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
  member?: string,
  onError?: (error: unknown) => void,
) => {
  const layout = options.map(({ capacity = 256, slotsPerPage = 64 }) => {
    const slots = Math.max(
      1,
      Math.min(
        slotsPerPage,
        device.limits.maxTextureArrayLayers,
        RASTER_PAGE_SLOT_STRIDE,
      ),
    );
    const pageCount = Math.min(MAX_RASTER_PAGES, Math.ceil(capacity / slots));
    return { slots, pageCount, reserved: 0 };
  });
  let remaining =
    Math.min(
      SURFACE_TEXTURE_SLOTS,
      device.limits.maxSampledTexturesPerShaderStage,
    ) - RESERVED_SURFACE_TEXTURE_SLOTS;
  for (let page = 0; page < MAX_RASTER_PAGES && remaining > 0; page++) {
    for (const layer of layout) {
      if (!remaining || page >= layer.pageCount) continue;
      layer.reserved++;
      remaining--;
    }
  }
  const requested = layout.reduce((sum, layer) => sum + layer.pageCount, 0);
  const available = layout.reduce((sum, layer) => sum + layer.reserved, 0);
  if (available < requested)
    onError?.(
      new RangeError(
        `Surface raster pages requested ${requested} and can bind ${available} on this device.`,
      ),
    );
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
    ({ tileSize, capacity: requestedTileCapacity = 256 }, layer) => {
      const { slots, reserved } = layout[layer]!;
      const limit = Math.min(reserved * slots, requestedTileCapacity);
      const pages: (TilePage | undefined)[] = Array.from({ length: reserved });
      const images = new Map<RasterImage, ImageBinding>();
      let upload: (() => void) | undefined;
      let backlog: readonly RasterImage[] = [];
      let cursor = 0;
      let room = 0;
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
        resources.cache.add(
          page.key,
          page.bytes,
          0,
          frame,
          () => {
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
          },
          member,
        );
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

      const uploadNext = () => {
        if (upload || room <= 0 || cursor === backlog.length) return;
        upload = resources.uploads.enqueue({
          priority: () => 1 / (2 + backlog[cursor]!.tile.z),
          run() {
            upload = undefined;
            room -= 1;
            insert(backlog[cursor++]!, resources.frame);
            uploadNext();
          },
        });
      };

      const neededUploads = (
        next: readonly RasterImage[],
        tiles: readonly TileId[],
      ) => {
        const byTile = new Map(
          next.map((image) => [tileKey(image.tile), image]),
        );
        const visited = new Set<string>();
        const needed = new Set<RasterImage>();
        for (const tile of tiles) {
          for (
            let level: TileId | undefined = tile;
            level;
            level = tileParent(level)
          ) {
            const key = tileKey(level);
            if (visited.has(key)) break;
            visited.add(key);
            const image = byTile.get(key);
            if (!image || image.size !== tileSize) continue;
            // An ancestor cannot improve a patch already covered by a resident image.
            if (images.has(image)) break;
            needed.add(image);
          }
        }
        return [...needed].sort((a, b) => a.tile.z - b.tile.z);
      };

      return {
        prepare(next: readonly RasterImage[], tiles: readonly TileId[]) {
          if (
            demand.length !== next.length ||
            next.some((image, index) => image !== demand[index])
          ) {
            pinned = new Set(next.filter(({ tile }) => tile.z <= 2));
            dirty = true;
          }
          demand = next;
          backlog = next.some((image) => !images.has(image))
            ? neededUploads(next, tiles)
            : [];
          cursor = 0;
          room = reusableSlots(resources.frame);
          blocked = backlog.length > room;
          if (!backlog.length || room <= 0) {
            upload?.();
            upload = undefined;
          }
          uploadNext();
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
          if (blocked && reusableSlots(frame + 1) > 0) resources.invalidate();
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
        textures: () => pages.map((page) => page?.texture ?? empty),
        dispose() {
          upload?.();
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

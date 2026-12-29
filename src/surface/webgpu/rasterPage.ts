import {
  MAX_RASTER_PAGES,
  RESERVED_SURFACE_TEXTURE_SLOTS,
  SURFACE_TEXTURE_SLOTS,
} from "../../webgpu/surfaceTextureSlots";
import type { ImageryPainter, ImagerySource, ImageryTile } from "../imagery";
import { OVERVIEW_ZOOM, REGIONAL_ZOOM } from "../overlayPyramid";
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
  /** Build a painter for each device. */
  readonly painter?: (gpuDevice: GPUDevice) => ImageryPainter;
};

export const imageryPageOptions = (
  inputSource: ImagerySource,
): RasterPageOptions => ({
  tileSize: inputSource.tileSize,
  capacity: inputSource.maximumTiles,
  painter:
    inputSource.kind === "generated"
      ? (device) => inputSource.painter(device)
      : undefined,
});

export const RASTER_PAGE_SLOT_STRIDE = 256;

type ImageBinding = {
  readonly image: ImageryTile;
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
    (
      {
        tileSize,
        capacity: requestedTileCapacity = 256,
        painter: createPainter,
      },
      mapLayer,
    ) => {
      const { slots, reserved } = layout[mapLayer]!;
      const painter = createPainter?.(device);
      const limit = Math.min(reserved * slots, requestedTileCapacity);
      const pages: (TilePage | undefined)[] = Array.from({ length: reserved });
      const bitmaps = new Map<ImageryTile, ImageBinding>();
      let upload: (() => void) | undefined;
      let pendingWork: readonly ImageryTile[] = [];
      let cursor = 0;
      let room = 0;
      let replacement:
        | { binding: ImageBinding; image: ImageryTile }
        | undefined;
      let requiredTiles: readonly ImageryTile[] = [];
      const available = new Map<string, ImageBinding>();
      let dirty = false;
      let blocked = false;
      let retained = new Set<ImageryTile>();

      const reusableSlots = (frame: number): number => {
        let count = 0;
        for (const [index, page] of pages.entries())
          count += page?.free.length ?? Math.min(slots, limit - index * slots);
        for (const binding of bitmaps.values())
          if (binding.used < frame - 1 && !retained.has(binding.image))
            count += 1;
        return count;
      };

      // A retired binding can still be on screen. A new tile at the same
      // coordinates or an ancestor can replace it without opening a gap.
      const coveredSlot = (frame: number) => {
        const candidates = new Map<string, ImageBinding>();
        for (const binding of bitmaps.values()) {
          if (binding.used >= frame || retained.has(binding.image)) continue;
          for (
            let tile: TileId | undefined = binding.image.tile;
            tile;
            tile = tileParent(tile)
          ) {
            const key = tileKey(tile);
            if (candidates.has(key)) break;
            candidates.set(key, binding);
          }
        }
        for (const image of pendingWork) {
          const binding = candidates.get(tileKey(image.tile));
          if (binding) return { binding, image };
        }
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
          key: cachePrefix + mapLayer + ":" + index,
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
            for (const [image, binding] of bitmaps)
              if (binding.page === index) bitmaps.delete(image);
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

      const addEntry = (
        bitmap: ImageryTile,
        frameState: number,
        evictable = (binding: ImageBinding) =>
          binding.used < frameState - 1 ||
          (replacement?.binding === binding && replacement.image === bitmap),
      ) => {
        let page = pages.findIndex((item) => Boolean(item?.free.length));
        if (page < 0) page = allocate(frameState);
        if (page < 0) {
          let oldest: ImageBinding | undefined;
          for (const binding of bitmaps.values()) {
            if (!evictable(binding) || retained.has(binding.image)) continue;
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
          bitmaps.delete(oldest.image);
          page = oldest.page;
          pages[page]!.free.push(oldest.slot);
        }
        const target = pages[page]!;
        const slot = target.free.pop()!;
        if (bitmap.pixels) {
          device.queue.writeTexture(
            { texture: target.texture, origin: [0, 0, slot] },
            bitmap.pixels as Uint8Array<ArrayBuffer>,
            { bytesPerRow: tileSize * 4 },
            [tileSize, tileSize, 1],
          );
        } else {
          if (!painter) throw new Error("Generated imagery requires a painter");
          encoder ??= device.createCommandEncoder({
            label: "upload surface imagery",
          });
          painter.paint(
            encoder,
            target.texture.createView({
              dimension: "2d",
              baseArrayLayer: slot,
              arrayLayerCount: 1,
              baseMipLevel: 0,
              mipLevelCount: 1,
            }),
            bitmap,
          );
        }
        if (target.texture.mipLevelCount > 1) {
          encoder ??= device.createCommandEncoder({
            label: "upload surface imagery",
          });
          encodeRasterMipmaps(device, target.texture, slot, encoder);
        }
        bitmaps.set(bitmap, { image: bitmap, page, slot, used: frameState });
        dirty = true;
      };

      const uploadNext = () => {
        if (upload || room <= 0 || cursor === pendingWork.length) return;
        upload = resources.uploads.enqueue({
          priority: () => 1 / (2 + pendingWork[cursor]!.tile.z),
          run() {
            upload = undefined;
            room -= 1;
            addEntry(pendingWork[cursor++]!, resources.frame);
            uploadNext();
          },
        });
      };

      const neededUploads = (
        entriesByTile: ReadonlyMap<string, ImageryTile>,
        tiles: readonly TileId[],
      ) => {
        const visited = new Set<string>();
        const required = new Set<ImageryTile>();
        for (const tile of tiles) {
          for (
            let level: TileId | undefined = tile;
            level;
            level = tileParent(level)
          ) {
            const key = tileKey(level);
            if (visited.has(key)) break;
            visited.add(key);
            const image = entriesByTile.get(key);
            if (!image || image.size !== tileSize) continue;
            // An ancestor cannot improve a patch already covered by a resident image.
            if (bitmaps.has(image)) break;
            required.add(image);
          }
        }
        return [...required].sort((a, b) => a.tile.z - b.tile.z);
      };

      const findFinestImage = (
        entriesByTile: ReadonlyMap<string, ImageryTile>,
        mapTile: TileId,
        found: (bitmap: ImageryTile) => boolean,
      ) => {
        for (let level: TileId | undefined = mapTile; level;) {
          const bitmap = entriesByTile.get(tileKey(level));
          if (bitmap && found(bitmap)) return bitmap;
          level = tileParent(level);
        }
      };

      let exposureFrame = -1;
      let exposureBudget = 0;
      // Protect current draws before reassigning retired slots.
      const buildDraw = (
        entriesByTile: ReadonlyMap<string, ImageryTile>,
        drawing: readonly TileId[],
        replacing: readonly TileId[],
        exposed: ReadonlySet<TileId>,
        frameState: number,
      ) => {
        const resident = (bitmap: ImageryTile) => bitmaps.has(bitmap);
        const gaps: TileId[] = [];
        for (const mapTile of drawing) {
          const image = findFinestImage(entriesByTile, mapTile, resident);
          if (image) bitmaps.get(image)!.used = frameState;
          if (
            !painter &&
            exposed.has(mapTile) &&
            (!image || image.tile.z <= REGIONAL_ZOOM)
          )
            gaps.push(mapTile);
        }
        const fits = (bitmap: ImageryTile) => bitmap.size === tileSize;
        const promote = (mapTile: TileId) => {
          const image = findFinestImage(entriesByTile, mapTile, fits);
          if (!image || bitmaps.has(image)) return false;
          addEntry(image, frameState, (binding) => binding.used < frameState);
          return true;
        };
        for (const tile of replacing) promote(tile);
        // Limit extra work to one 3x3 forecast ring, even on a large pan.
        if (exposureFrame !== frameState) {
          exposureFrame = frameState;
          exposureBudget = 9;
        }
        for (const tile of gaps) {
          if (!exposureBudget) break;
          if (promote(tile)) exposureBudget--;
        }
      };

      return {
        /**
         * Budget normal uploads. Pin visible images and immediately upload the
         * finest available zoom-out replacements.
         */
        prepare(
          nextValue: readonly ImageryTile[],
          tileSet: readonly TileId[],
          drawing: readonly TileId[],
          replacing: readonly TileId[],
          exposed: ReadonlySet<TileId>,
        ) {
          if (
            requiredTiles.length !== nextValue.length ||
            nextValue.some((image, index) => image !== requiredTiles[index])
          ) {
            retained = new Set(
              nextValue.filter(
                ({ tile: mapTile }) => mapTile.z <= OVERVIEW_ZOOM,
              ),
            );
            dirty = true;
          }
          requiredTiles = nextValue;
          const entriesByTile = new Map(
            nextValue.map((bitmap) => [tileKey(bitmap.tile), bitmap]),
          );
          buildDraw(
            entriesByTile,
            drawing,
            replacing,
            exposed,
            resources.frame,
          );
          pendingWork = nextValue.some((image) => !bitmaps.has(image))
            ? neededUploads(entriesByTile, tileSet)
            : [];
          cursor = 0;
          room = reusableSlots(resources.frame);
          blocked = pendingWork.length > room;
          replacement =
            !room && blocked ? coveredSlot(resources.frame) : undefined;
          if (replacement) {
            pendingWork = [replacement.image];
            room = 1;
          }
          if (!pendingWork.length || room <= 0) {
            upload?.();
            upload = undefined;
          }
          uploadNext();
        },
        commit() {
          if (!dirty) return;
          dirty = false;
          const before = new Map(available);
          available.clear();
          for (const image of requiredTiles) {
            const cacheKey = tileKey(image.tile);
            // Continue displaying the prior binding while painting.
            const binding = bitmaps.get(image) ?? before.get(cacheKey);
            if (binding && bitmaps.get(binding.image) === binding)
              available.set(cacheKey, binding);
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
          if (!binding || bitmaps.get(binding.image) !== binding) return false;
          binding.used = frame;
          const page = pages[binding.page];
          if (page) resources.cache.markUsed(page.key, frame);
          return true;
        },
        textures: () => pages.map((page) => page?.texture ?? empty),
        release(payload: unknown) {
          painter?.release(payload);
        },
        residentBytes: () => painter?.residentBytes() ?? 0,
        dispose() {
          upload?.();
          painter?.dispose();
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
    bytes: () =>
      layers.reduce(
        (total, mapLayer) => total + mapLayer.residentBytes(),
        bytes,
      ),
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

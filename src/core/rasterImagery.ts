import { WGS84_A } from "./ellipsoid";
import { createLruCache } from "./lru";
import { integerAtLeast } from "./numeric";
import type { SceneStreamedMemberContext } from "./streamedMember";
import { tileKey, tileParent, type TileId } from "./webMercator";

export type RasterSource = {
  readonly template: string;
  readonly tileSize: number;
  readonly minZoom?: number;
  readonly maxZoom: number;
  readonly scheme?: "xyz" | "tms";
  /** Optional prefix for WMTS matrix identifiers such as EPSG:3857:<zoom>. */
  readonly matrixPrefix?: string;
  /** Limit visible tiles and their fallback chain to the renderer's page capacity. */
  readonly maximumTiles: number;
};

export type RasterImage = {
  readonly tile: TileId;
  readonly size: number;
  /** Row-major, top-left origin, premultiplied RGBA8. */
  readonly pixels: Uint8Array;
};

const WEB_MERCATOR_HALF = Math.PI * WGS84_A;

export const rasterTileUrl = (source: RasterSource, tile: TileId): string => {
  const { x, y, z } = tile;
  const count = 2 ** z;
  const span = (2 * WEB_MERCATOR_HALF) / count;
  const row = source.scheme === "tms" ? count - 1 - y : y;
  const west = x * span - WEB_MERCATOR_HALF;
  const north = WEB_MERCATOR_HALF - y * span;
  const values: Record<string, string> = {
    x: String(x),
    y: String(row),
    z: String(z),
    TileCol: String(x),
    TileRow: String(row),
    TileMatrix: `${source.matrixPrefix ?? ""}${z}`,
    "bbox-epsg-3857": [west, north - span, west + span, north].join(","),
  };
  return source.template.replace(
    /\{([^}]+)\}/g,
    (token, key: string) => values[key] ?? token,
  );
};

export const decodeRasterImage = async (
  blob: Blob,
  tile: TileId,
  size: number,
): Promise<RasterImage> => {
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  try {
    if (bitmap.width !== size || bitmap.height !== size) {
      throw new Error(
        `Raster tile ${tileKey(tile)} is ${bitmap.width} x ${bitmap.height}, expected ${size} x ${size}`,
      );
    }
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Raster decode requires a 2D canvas");
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, size, size).data;
    const pixels = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3]!;
      for (let channel = 0; channel < 3; channel += 1) {
        pixels[i + channel] = Math.round((data[i + channel]! * alpha) / 255);
      }
      pixels[i + 3] = alpha;
    }
    return { tile, size, pixels };
  } finally {
    bitmap.close();
  }
};

const MAX_RASTER_ZOOM = 30;

export const createRasterImagery = (
  context: SceneStreamedMemberContext,
  source: RasterSource,
) => {
  const size = integerAtLeast("tileSize", source.tileSize, 1);
  const capacity = integerAtLeast("maximumTiles", source.maximumTiles, 1);
  const maxZoom = integerAtLeast("maxZoom", source.maxZoom, 0);
  const minZoom = integerAtLeast("minZoom", source.minZoom ?? 0, 0);
  if (maxZoom > MAX_RASTER_ZOOM || minZoom > maxZoom) {
    throw new RangeError("Invalid raster zoom range");
  }
  const warm = createLruCache<string, RasterImage>({
    maxBytes: 16 * 1024 * 1024,
  });
  const active = new Map<string, RasterImage>();
  let demanded = new Map<string, TileId>();
  let snapshot: readonly RasterImage[] = [];
  let progress = 0;
  const publish = () => {
    snapshot = [...demanded.keys()].flatMap((key) => {
      const image = active.get(key);
      return image ? [image] : [];
    });
  };

  const requests = context.memory.admission.createOwner({
    concurrency: context.memory.admission.capacity(),
    operation(key) {
      const tile = demanded.get(key)!;
      return {
        lane: "network",
        async start(signal) {
          const response = await fetch(rasterTileUrl(source, tile), { signal });
          if (!response.ok)
            throw new Error(`Raster ${key} returned HTTP ${response.status}`);
          const blob = await response.blob();
          return {
            next: {
              lane: "compute",
              async start() {
                return { value: await decodeRasterImage(blob, tile, size) };
              },
            },
          };
        },
      };
    },
    onLoaded(key, image) {
      active.set(key, image);
      publish();
      progress += 1;
      context.scheduleRender();
    },
    onFailed() {
      progress += 1;
      context.scheduleRender();
    },
    onChange: context.onWorkChange,
  });

  return {
    update(tiles: readonly TileId[]) {
      const visible = new Map<string, TileId>();
      for (const tile of tiles) {
        let current: TileId | undefined = tile;
        if (tile.z < minZoom) continue;
        while (current) {
          if (current.z <= maxZoom && current.z >= minZoom) {
            visible.set(tileKey(current), current);
          }
          current = tileParent(current);
        }
      }
      // Fund coverage first. Preserve traversal priority among a level's tiles.
      demanded = new Map(
        [...visible].sort((a, b) => a[1].z - b[1].z).slice(0, capacity),
      );
      for (const [key, image] of active) {
        if (demanded.has(key)) continue;
        active.delete(key);
        warm.set(key, image, image.pixels.byteLength);
      }
      const missing: string[] = [];
      for (const key of demanded.keys()) {
        if (active.has(key)) continue;
        const cached = warm.get(key);
        if (cached) {
          warm.delete(key);
          active.set(key, cached);
        } else {
          missing.push(key);
        }
      }
      requests.want(missing);
      publish();
    },
    images: () => snapshot,
    work() {
      const counts = requests.counts();
      return {
        operations: counts.queued + counts.retrying + counts.wantedReading,
        physical: counts.physical,
        progressSerial: progress,
      };
    },
    dispose() {
      requests.dispose();
      snapshot = [];
      demanded.clear();
      active.clear();
      warm.clear();
    },
  };
};

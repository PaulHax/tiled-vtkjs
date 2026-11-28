import { WGS84_A } from "./ellipsoid";
import { createLruCache } from "./lru";
import { finiteAbove, integerAtLeast } from "./numeric";
import { distanceToBox } from "./orientedBox";
import { projectedErrorCssPx, type SceneCamera } from "./sceneCamera";
import type { SurfacePatch } from "./surfacePatch";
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
  readonly targetTexelSize?: number;
  readonly texelUnits?: "css" | "device";
  readonly levelRule?: "at-most" | "nearest";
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

export const RASTER_GRID_SIDE = 4;
const RASTER_GRID_DEPTH = Math.log2(RASTER_GRID_SIDE);
const MAX_RASTER_ZOOM = 30;

/** The imagery cut can run ahead of or behind the geometry cut. */
const imageZoom = (
  patch: SurfacePatch,
  camera: SceneCamera,
  size: number,
  target: number,
  rule: RasterSource["levelRule"],
) => {
  const bounds = patch.surfaceBounds;
  const width = 2 * Math.max(bounds.halfExtents[0], bounds.halfExtents[1]);
  const projectedWidth = projectedErrorCssPx(
    camera,
    width,
    distanceToBox(bounds, camera.eye),
  );
  const zoom = patch.tile.z + Math.log2(projectedWidth / (size * target));
  return rule === "nearest" ? Math.round(zoom) : Math.ceil(zoom);
};

export const createRasterImagery = (
  context: SceneStreamedMemberContext,
  source: RasterSource,
) => {
  const size = integerAtLeast("tileSize", source.tileSize, 1);
  const capacity = integerAtLeast("maximumTiles", source.maximumTiles, 1);
  const maxZoom = integerAtLeast("maxZoom", source.maxZoom, 0);
  const minZoom = integerAtLeast("minZoom", source.minZoom ?? 0, 0);
  const texelSize = finiteAbove(
    "targetTexelSize",
    source.targetTexelSize ?? 1,
    0,
  );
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
    update(patches: readonly SurfacePatch[], camera?: SceneCamera) {
      const visible = new Map<string, TileId>();
      if (camera) {
        const cssTexelSize =
          source.texelUnits === "device"
            ? texelSize / camera.devicePixelRatio
            : texelSize;
        for (const patch of patches) {
          const tile = patch.tile;
          const upper = Math.min(maxZoom, tile.z + RASTER_GRID_DEPTH);
          if (minZoom > upper) continue;
          const zoom = Math.max(
            minZoom,
            Math.min(
              upper,
              imageZoom(patch, camera, size, cssTexelSize, source.levelRule),
            ),
          );
          const append = (target: TileId) => {
            let current: TileId | undefined = target;
            while (current && current.z >= minZoom) {
              const key = tileKey(current);
              if (visible.has(key)) break;
              visible.set(key, current);
              current = tileParent(current);
            }
          };
          if (zoom <= tile.z) {
            const divisor = 2 ** (tile.z - zoom);
            append({
              z: zoom,
              x: Math.floor(tile.x / divisor),
              y: Math.floor(tile.y / divisor),
            });
          } else {
            const side = 2 ** (zoom - tile.z);
            for (let y = 0; y < side; y += 1) {
              for (let x = 0; x < side; x += 1) {
                append({ z: zoom, x: tile.x * side + x, y: tile.y * side + y });
              }
            }
          }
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

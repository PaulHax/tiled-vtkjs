import { boxOccludee } from "./horizon";
import { readRgbaTile } from "./imagePixels";
import { createLruCache } from "./lru";
import { finiteAtLeast, integerAtLeast } from "./numeric";
import type { OrientedBox } from "./orientedBox";
import type { RequestStage } from "./requestAdmission";
import { rasterTileUrl, type RasterSource } from "./rasterImagery";
import type { SceneFrame } from "./sceneFrame";
import type { SurfaceGeometrySource } from "./surfaceMember";
import {
  DEFAULT_SEGMENTS,
  describeFlatPatch,
  exaggerateHeight,
  tessellatePatch,
  patchSampleHeight,
  type HeightExaggeration,
  type SurfacePatch,
} from "./surfacePatch";
import { retryTileResponse, TileResponseError } from "./tileResponse";
import type { SurfaceNode } from "./surfaceSelection";
import {
  latitudeToMercatorY,
  tileKey,
  tileRectangle,
  type TileId,
} from "./webMercator";

export type ElevationTile = {
  readonly tile: TileId;
  readonly size: number;
  /** Pixel-center samples stored as meters. NaN denotes missing data. */
  readonly heights: Float32Array;
};

export type TerrainSource = Pick<
  RasterSource,
  "template" | "tileSize" | "maxZoom" | "scheme" | "matrixPrefix"
> & {
  readonly encoding: "terrarium" | "terrain-rgb";
  readonly noDataAlpha?: number;
  /** Regional ellipsoidal elevation in meters with blend weight in [0, 1]. */
  readonly sampleOverlay?: (
    longitude: number,
    latitude: number,
  ) => { readonly height: number; readonly weight: number } | undefined;
  readonly reference:
    | { readonly kind: "ellipsoidal" }
    | {
        readonly kind: "orthometric";
        readonly geoidOffset: (
          longitude: number,
          latitude: number,
        ) => number | undefined;
      };
  /** Conservative bounds in ellipsoidal meters, including datum correction. */
  readonly minimumHeight: number;
  readonly maximumHeight: number;
  /** Source error at its finest zoom, in meters. */
  readonly finestError: number;
  readonly segments?: number;
  readonly exaggeration?: HeightExaggeration;
};

export const decodeElevationTile = async (
  body: Blob,
  tile: TileId,
  size: number,
  encoding: TerrainSource["encoding"],
  noDataAlpha = 0,
): Promise<ElevationTile> => {
  const pixels = await readRgbaTile(body, size);
  const heights = new Float32Array(size * size);
  for (let i = 0; i < heights.length; i += 1) {
    const offset = i * 4;
    const r = pixels[offset]!;
    const g = pixels[offset + 1]!;
    const b = pixels[offset + 2]!;
    heights[i] =
      pixels[offset + 3] === noDataAlpha
        ? NaN
        : encoding === "terrarium"
          ? 256 * r + g + b / 256 - 32768
          : (r * 65536 + g * 256 + b) * 0.1 - 10000;
  }
  return { tile, size, heights };
};

export const sampleElevation = (
  tile: ElevationTile,
  longitude: number,
  latitude: number,
  neighbor?: (tile: TileId) => ElevationTile | undefined,
): number | undefined => {
  const { size, tile: id } = tile;
  const world = 2 ** id.z;
  const x =
    (((longitude + Math.PI) / (2 * Math.PI)) * world - id.x) * size - 0.5;
  const y = (latitudeToMercatorY(latitude) * world - id.y) * size - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const wx = x - x0;
  const wy = y - y0;
  const value = (column: number, row: number) => {
    const dx = Math.floor(column / size);
    const dy = Math.floor(row / size);
    if (!dx && !dy) return tile.heights[row * size + column]!;
    const neighborY = id.y + dy;
    const adjacent =
      neighborY >= 0 && neighborY < world
        ? neighbor?.({
            z: id.z,
            x: (((id.x + dx) % world) + world) % world,
            y: neighborY,
          })
        : undefined;
    if (adjacent?.size === size)
      return adjacent.heights[(row - dy * size) * size + column - dx * size]!;
    const clampedX = Math.max(0, Math.min(size - 1, column));
    const clampedY = Math.max(0, Math.min(size - 1, row));
    return tile.heights[clampedY * size + clampedX]!;
  };
  let height = 0;
  for (const [column, row, weight] of [
    [x0, y0, (1 - wx) * (1 - wy)],
    [x0 + 1, y0, wx * (1 - wy)],
    [x0, y0 + 1, (1 - wx) * wy],
    [x0 + 1, y0 + 1, wx * wy],
  ] as const) {
    if (weight <= 1e-12) continue;
    const sample = value(column, row);
    if (!Number.isFinite(sample)) return undefined;
    height += sample * weight;
  }
  return height;
};

const pad = (
  box: OrientedBox,
  tangent: number,
  vertical: number,
): OrientedBox => ({
  ...box,
  halfExtents: [
    box.halfExtents[0] + tangent,
    box.halfExtents[1] + tangent,
    box.halfExtents[2] + vertical,
  ],
});

export const createTerrainSurfaceSource = (
  frame: SceneFrame,
  source: TerrainSource,
): SurfaceGeometrySource & {
  referenceHeight(
    longitude: number,
    latitude: number,
    patchHeight: number | undefined,
  ): number | undefined;
} => {
  const size = integerAtLeast("tileSize", source.tileSize, 1);
  const maxZoom = integerAtLeast("maxZoom", source.maxZoom, 0);
  if (
    maxZoom > 30 ||
    !Number.isFinite(source.minimumHeight) ||
    !Number.isFinite(source.maximumHeight) ||
    source.minimumHeight > source.maximumHeight
  ) {
    throw new RangeError("Invalid terrain bounds or zoom");
  }
  const finestError = finiteAtLeast("finestError", source.finestError, 0);
  const segments = source.segments ?? DEFAULT_SEGMENTS;
  const minimum = Math.min(
    0,
    exaggerateHeight(source.minimumHeight, source.exaggeration),
  );
  const maximum = Math.max(
    0,
    exaggerateHeight(source.maximumHeight, source.exaggeration),
  );
  const boundsPadding = Math.max(-minimum, maximum);
  const metadata = createLruCache<string, SurfaceNode>({
    maxBytes: 512 * 1024,
  });
  const decoded = createLruCache<string, ElevationTile | null>({
    maxBytes: 16 * 1024 * 1024,
  });
  const reading = new Set<string>();
  const dataError = (tile: TileId) =>
    finestError *
    2 ** Math.max(0, maxZoom - tile.z) *
    Math.max(1, source.exaggeration?.scale ?? 1);
  const patchFor = (tile: TileId, dem: ElevationTile | undefined) =>
    tessellatePatch(frame, tile, {
      segments,
      dataError: dataError(tile),
      exaggeration: source.exaggeration,
      horizonMinimumHeight: minimum,
      height(longitude, latitude) {
        const local = source.sampleOverlay?.(longitude, latitude);
        if (local?.weight === 1) return local.height;
        const raw = dem && sampleElevation(dem, longitude, latitude);
        if (raw === undefined) return local?.height;
        const offset =
          source.reference.kind === "orthometric"
            ? source.reference.geoidOffset(longitude, latitude)
            : 0;
        if (offset === undefined) return local?.height;
        const base = raw + offset;
        return local ? base + local.weight * (local.height - base) : base;
      },
    });
  return {
    upsample(tile, ancestor) {
      const count = 2 ** ancestor.tile.z;
      const west = ancestor.tile.x / count;
      const east = (ancestor.tile.x + 1) / count;
      const north = ancestor.tile.y / count;
      const south = (ancestor.tile.y + 1) / count;
      const patch = tessellatePatch(frame, tile, {
        segments: ancestor.segments,
        dataError: ancestor.errors.data,
        exaggeration: ancestor.exaggeration,
        horizonMinimumHeight: minimum,
        height(longitude, latitude) {
          const overlay = source.sampleOverlay?.(longitude, latitude);
          if (overlay?.weight === 1) return overlay.height;
          // A descendant includes its ancestor's shared boundary despite projection roundoff.
          const x = Math.max(
            west,
            Math.min(east, (longitude + Math.PI) / (2 * Math.PI)),
          );
          const y = Math.max(
            north,
            Math.min(south, latitudeToMercatorY(latitude)),
          );
          return patchSampleHeight(ancestor, x, y) ?? overlay?.height;
        },
      });
      return {
        ...patch,
        elevationAncestor: ancestor.elevationAncestor ?? ancestor.tile,
      };
    },
    referenceHeight(longitude, latitude, patchHeight) {
      const overlay = source.sampleOverlay?.(longitude, latitude);
      // A feathered patch height already includes the blended overlay.
      return overlay && (overlay.weight === 1 || patchHeight === undefined)
        ? exaggerateHeight(overlay.height, source.exaggeration)
        : patchHeight;
    },
    shouldRetry: retryTileResponse,
    describe(tile) {
      const key = tileKey(tile);
      const saved = metadata.get(key);
      if (saved) return saved;
      const patch = describeFlatPatch(frame, tile, segments, dataError(tile));
      // Elevation displaces a point along its geodetic normal. Near a tile's
      // center almost all that displacement lies on the box's vertical axis.
      const rect = tileRectangle(tile);
      const angle = (rect.east - rect.west) / 2 + rect.north - rect.south;
      const tangent = boundsPadding * Math.sin(Math.min(Math.PI / 2, angle));
      const cap = tile.y === 0 || tile.y === 2 ** tile.z - 1;
      const bounds = pad(
        patch.bounds,
        cap ? boundsPadding : tangent,
        boundsPadding,
      );
      const description: SurfaceNode = {
        tile,
        bounds,
        surfaceBounds: pad(patch.surfaceBounds, tangent, boundsPadding),
        occludee: boxOccludee(frame, bounds, minimum - patch.errors.chordSag),
        errors: patch.errors,
        geometricError: patch.geometricError,
      };
      metadata.set(key, description, 256);
      return description;
    },
    request(tile) {
      const z = Math.min(maxZoom, tile.z);
      const divisor = 2 ** (tile.z - z);
      const id = {
        z,
        x: Math.floor(tile.x / divisor),
        y: Math.floor(tile.y / divisor),
      };
      const key = tileKey(id);
      const mesh = (
        elevation: ElevationTile | null,
      ): RequestStage<SurfacePatch> => ({
        lane: "compute",
        start: () => ({ value: patchFor(tile, elevation ?? undefined) }),
      });
      const cached = decoded.get(key);
      if (cached !== undefined) return mesh(cached);
      return {
        lane: "network",
        // Overzoomed patches share the decoded DEM. An adjacent DEM is only
        // needed when its own patch is selected, and drawn edges meet in the renderer.
        ready: () => !reading.has(key),
        async start(signal) {
          const saved = decoded.get(key);
          if (saved !== undefined) return { next: mesh(saved) };
          reading.add(key);
          let decoding = false;
          try {
            const response = await fetch(rasterTileUrl(source, id), { signal });
            if (response.status === 404 || response.status === 410) {
              decoded.set(key, null, 1);
              return { next: mesh(null) };
            }
            if (!response.ok)
              throw new TileResponseError(`Elevation ${key}`, response.status);
            const body = await response.blob();
            decoding = true;
            return {
              next: {
                lane: "compute",
                release: () => {
                  reading.delete(key);
                },
                async start(signal) {
                  const elevation = await decodeElevationTile(
                    body,
                    id,
                    size,
                    source.encoding,
                    source.noDataAlpha,
                  );
                  signal.throwIfAborted();
                  decoded.set(key, elevation, elevation.heights.byteLength);
                  return { value: patchFor(tile, elevation) };
                },
              },
            };
          } finally {
            if (!decoding) reading.delete(key);
          }
        },
      };
    },
  };
};

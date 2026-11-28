import type { Vec3 } from "./geometry";
import { occludeeFromPositions } from "./horizon";
import { readRgbaTile } from "./imagePixels";
import { createLruCache } from "./lru";
import { finiteAtLeast, integerAtLeast } from "./numeric";
import type { OrientedBox } from "./orientedBox";
import type { RequestStage } from "./requestAdmission";
import { rasterTileUrl, type RasterSource } from "./rasterImagery";
import { sceneToEcef, type SceneFrame } from "./sceneFrame";
import type { SurfaceGeometrySource } from "./surfaceMember";
import {
  DEFAULT_SEGMENTS,
  exaggerateHeight,
  tessellatePatch,
  type HeightExaggeration,
  type SurfacePatch,
} from "./surfacePatch";
import { retryTileResponse, TileResponseError } from "./tileResponse";
import type { SurfaceNode } from "./surfaceSelection";
import { latitudeToMercatorY, tileKey, type TileId } from "./webMercator";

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

const pad = (box: OrientedBox, distance: number): OrientedBox => ({
  ...box,
  halfExtents: [
    box.halfExtents[0] + distance,
    box.halfExtents[1] + distance,
    box.halfExtents[2] + distance,
  ],
});

const boxOccludee = (
  frame: SceneFrame,
  box: OrientedBox,
  minimumHeight: number,
) => {
  const corners: number[] = [];
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      for (const z of [-1, 1]) {
        const corner = box.center.map(
          (p, i) =>
            p +
            box.axes[0][i]! * box.halfExtents[0] * x +
            box.axes[1][i]! * box.halfExtents[1] * y +
            box.axes[2][i]! * box.halfExtents[2] * z,
        ) as unknown as Vec3;
        corners.push(...sceneToEcef(frame, corner));
      }
    }
  }
  return occludeeFromPositions(
    corners,
    sceneToEcef(frame, box.center),
    minimumHeight,
  );
};

export const createTerrainSurfaceSource = (
  frame: SceneFrame,
  source: TerrainSource,
): SurfaceGeometrySource => {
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
  const patchFor = (
    tile: TileId,
    dem: ElevationTile | undefined,
    neighbors: ReadonlyMap<string, ElevationTile>,
  ) =>
    tessellatePatch(frame, tile, {
      segments,
      dataError: dataError(tile),
      exaggeration: source.exaggeration,
      horizonMinimumHeight: minimum,
      height(longitude, latitude) {
        if (!dem) return undefined;
        const height = sampleElevation(dem, longitude, latitude, (id) =>
          neighbors.get(tileKey(id)),
        );
        if (height === undefined || source.reference.kind === "ellipsoidal")
          return height;
        const offset = source.reference.geoidOffset(longitude, latitude);
        return offset === undefined ? undefined : height + offset;
      },
    });
  return {
    shouldRetry: retryTileResponse,
    describe(tile) {
      const key = tileKey(tile);
      const saved = metadata.get(key);
      if (saved) return saved;
      const patch = tessellatePatch(frame, tile, {
        segments,
        dataError: dataError(tile),
      });
      const bounds = pad(patch.bounds, boundsPadding);
      const description: SurfaceNode = {
        tile,
        bounds,
        surfaceBounds: pad(patch.surfaceBounds, boundsPadding),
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
      const ownKey = tileKey(id);
      const neighborhood = new Map<string, TileId>([[ownKey, id]]);
      const world = 2 ** z;
      for (let dy = -1; dy <= 1; dy += 1) {
        const y = id.y + dy;
        if (y < 0 || y >= world) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const adjacent = { z, x: (id.x + dx + world) % world, y };
          neighborhood.set(tileKey(adjacent), adjacent);
        }
      }
      const todo = [...neighborhood];
      const samples = new Map<string, ElevationTile>();
      const mesh: RequestStage<SurfacePatch> = {
        lane: "compute",
        start: () => ({ value: patchFor(tile, samples.get(ownKey), samples) }),
      };
      // Each edge dependency yields its network and compute admission before
      // the next one starts, and the patch retains the inputs for its own cut.
      const read = (index: number): RequestStage<SurfacePatch> => {
        const entry = todo[index];
        if (!entry) return mesh;
        const [key, id] = entry;
        const nextFromCache = (cached: ElevationTile | null) => {
          if (cached) samples.set(key, cached);
          return cached || index !== 0 ? read(index + 1) : mesh;
        };
        const cached = decoded.get(key);
        if (cached !== undefined) return nextFromCache(cached);
        return {
          lane: "network",
          // Neighbors can be requested by several geometry patches. Wait for
          // an in-flight decode without reserving a network or worker slot.
          ready: () => !reading.has(key),
          async start(signal) {
            const finished = decoded.get(key);
            if (finished !== undefined)
              return { next: nextFromCache(finished) };
            reading.add(key);
            let decoding = false;
            try {
              let response: Response;
              try {
                response = await fetch(rasterTileUrl(source, id), { signal });
              } catch (error) {
                signal.throwIfAborted();
                if (index === 0) throw error;
                return { next: read(index + 1) };
              }
              if (response.status === 404) {
                decoded.set(key, null, 1);
                return { next: index === 0 ? mesh : read(index + 1) };
              }
              if (!response.ok) {
                if (index === 0)
                  throw new TileResponseError(
                    `Elevation ${key}`,
                    response.status,
                  );
                return { next: read(index + 1) };
              }
              const body = await response.blob();
              decoding = true;
              return {
                next: {
                  lane: "compute",
                  release: () => {
                    reading.delete(key);
                  },
                  async start(signal) {
                    let elevation: ElevationTile;
                    try {
                      elevation = await decodeElevationTile(
                        body,
                        id,
                        size,
                        source.encoding,
                        source.noDataAlpha,
                      );
                    } catch (error) {
                      if (index === 0) throw error;
                      return { next: read(index + 1) };
                    }
                    signal.throwIfAborted();
                    decoded.set(key, elevation, elevation.heights.byteLength);
                    samples.set(key, elevation);
                    return { next: read(index + 1) };
                  },
                },
              };
            } finally {
              if (!decoding) reading.delete(key);
            }
          },
        };
      };
      return read(0);
    },
  };
};

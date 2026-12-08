import type { Attribution } from "../core/attribution";
import { boxOccludee } from "../core/horizon";
import { readRgbaTile } from "./imagePixels";
import { createLruCache } from "../core/lru";
import { finiteAtLeast, integerAtLeast } from "../core/numeric";
import type { OrientedBox } from "../core/orientedBox";
import type { LoadStage } from "../core/stream/loadStages";
import { rasterTileUrl, type RasterSource } from "./rasterImagery";
import type { SceneFrame } from "../core/sceneFrame";
import type { SurfaceGeometrySource } from "./surfaceMember";
import {
  DEFAULT_SEGMENTS,
  describeFlatPatch,
  exaggerateHeight,
  samplePatchHeights,
  patchSampleHeight,
  type HeightExaggeration,
  type SurfacePatch,
} from "./surfacePatch";
import { readTileTransport, TileResponseError } from "../core/tileResponse";
import { rasterCovers, type SurfaceNode } from "./surfaceCut";
import {
  latitudeToMercatorY,
  tileKey,
  tileRectangle,
  type TileId,
} from "../core/webMercator";

export type ElevationTile = {
  readonly tile: TileId;
  readonly size: number;
  /** Pixel-center samples stored as meters. NaN denotes missing data. */
  readonly heights: Float32Array;
};

export type TerrainSource = Pick<
  RasterSource,
  "template" | "tileSize" | "maxZoom" | "scheme" | "matrixPrefix" | "coverage"
> & {
  readonly attribution?: Attribution;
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

type ElevationEdges = {
  readonly serial: number;
  readonly size: number;
  readonly bytes: number;
  sample(column: number, row: number): number;
};

const elevationEdges = (
  { size, heights }: ElevationTile,
  serial: number,
): ElevationEdges => {
  const edges = new Float32Array(4 * size);
  for (let i = 0; i < size; i += 1) {
    edges[i] = heights[i]!;
    edges[size + i] = heights[(size - 1) * size + i]!;
    edges[2 * size + i] = heights[i * size]!;
    edges[3 * size + i] = heights[i * size + size - 1]!;
  }
  return {
    serial,
    size,
    bytes: edges.byteLength,
    sample(column, row) {
      if (row === 0) return edges[column]!;
      if (row === size - 1) return edges[size + column]!;
      if (column === 0) return edges[2 * size + row]!;
      return edges[3 * size + row]!;
    },
  };
};

export const sampleElevation = (
  tile: ElevationTile,
  longitude: number,
  latitude: number,
  neighbor?: (tile: TileId) => ElevationTile | ElevationEdges | undefined,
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
    if (adjacent?.size === size) {
      const col = column - dx * size;
      const line = row - dy * size;
      return "heights" in adjacent
        ? adjacent.heights[line * size + col]!
        : adjacent.sample(col, line);
    }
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
  const flatMetadata = createLruCache<
    string,
    ReturnType<typeof describeFlatPatch>
  >({ maxBytes: 512 * 1024 });
  const covers = (tile: TileId) => rasterCovers(source, tile);
  const dataError = (tile: TileId) =>
    finestError *
    2 ** Math.max(0, maxZoom - tile.z) *
    Math.max(1, source.exaggeration?.scale ?? 1);
  const optionsFor = (
    tile: TileId,
    dem: ElevationTile,
    neighbor: (tile: TileId) => ElevationTile | ElevationEdges | undefined,
  ) => ({
    segments,
    dataError: dataError(tile),
    exaggeration: source.exaggeration,
    horizonMinimumHeight: minimum,
    height(longitude: number, latitude: number) {
      const local = source.sampleOverlay?.(longitude, latitude);
      if (local?.weight === 1) return local.height;
      const raw = sampleElevation(dem, longitude, latitude, neighbor);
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
  type PatchElevation = {
    readonly serial: number;
    readonly dem: ElevationTile;
    readonly adjacent: ReadonlyMap<string, ElevationEdges>;
  };
  const samples = new WeakMap<SurfacePatch, PatchElevation>();
  let nextSerial = 0;
  const neighbors = (
    tile: TileId,
    lookup: ((tile: TileId) => SurfacePatch | undefined) | undefined,
    previous: ReadonlyMap<string, ElevationEdges>,
  ): ReadonlyMap<string, ElevationEdges> => {
    if (!lookup) return previous;
    const world = 2 ** tile.z;
    let updated: Map<string, ElevationEdges> | undefined;
    for (let dy = -1; dy <= 1; dy += 1) {
      const y = tile.y + dy;
      if (y < 0 || y >= world) continue;
      for (let dx = -1; dx <= 1; dx += 1) {
        const x = (tile.x + dx + world) % world;
        if (x === tile.x && y === tile.y) continue;
        const neighbor = { z: tile.z, x, y };
        const patch = lookup(neighbor);
        const elevation = patch && samples.get(patch);
        if (!elevation) continue;
        const key = tileKey(neighbor);
        if ((updated ?? previous).get(key)?.serial === elevation.serial)
          continue;
        updated ??= new Map(previous);
        updated.set(key, elevationEdges(elevation.dem, elevation.serial));
      }
    }
    return updated ?? previous;
  };
  const prepare = async (
    tile: TileId,
    elevation: PatchElevation,
    preparation: Parameters<SurfaceGeometrySource["request"]>[1],
    signal: AbortSignal,
  ) => {
    const id = tileKey(tile);
    const { dem, adjacent } = elevation;
    const { height, ...geometry } = optionsFor(tile, dem, (neighbor) => {
      const key = tileKey(neighbor);
      return key === id ? dem : adjacent.get(key);
    });
    const heights = samplePatchHeights(tile, segments, height);
    const patch = await preparation.patch(
      { frame, tile, options: geometry, heights },
      signal,
    );
    samples.set(patch, elevation);
    return patch;
  };

  const flat = (
    tile: TileId,
    preparation: Parameters<SurfaceGeometrySource["request"]>[1],
    signal: AbortSignal,
  ) => preparation.patch({ frame, tile, options: { segments } }, signal);

  return {
    async upsample(tile, ancestor, preparation, signal) {
      if (!covers(tile)) return flat(tile, preparation, signal);
      const count = 2 ** ancestor.tile.z;
      const west = ancestor.tile.x / count;
      const east = (ancestor.tile.x + 1) / count;
      const north = ancestor.tile.y / count;
      const south = (ancestor.tile.y + 1) / count;
      const { height, ...geometry } = {
        segments: ancestor.segments,
        dataError: ancestor.errors.data,
        exaggeration: ancestor.exaggeration,
        horizonMinimumHeight: minimum,
        height(longitude: number, latitude: number) {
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
      };
      const heights = samplePatchHeights(tile, ancestor.segments, height);
      const patch = await preparation.patch(
        {
          frame,
          tile,
          options: geometry,
          heights,
        },
        signal,
      );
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
    maxZoom,
    describe(tile, envelope) {
      const key = tileKey(tile);
      const saved = envelope ? undefined : metadata.get(key);
      if (saved) return saved;
      let patch = flatMetadata.get(key);
      if (!patch) {
        patch = describeFlatPatch(
          frame,
          tile,
          segments,
          covers(tile) ? dataError(tile) : 0,
        );
        flatMetadata.set(key, patch, 224);
      }
      if (!covers(tile))
        return {
          tile,
          ...patch,
          occludee: boxOccludee(frame, patch.bounds, -patch.errors.chordSag),
        };
      // Elevation displaces a point along its geodetic normal. Near a tile's
      // center almost all that displacement lies on the box's vertical axis.
      const rect = tileRectangle(tile);
      const angle = (rect.east - rect.west) / 2 + rect.north - rect.south;
      const cap = tile.y === 0 || tile.y === 2 ** tile.z - 1;
      if (
        envelope &&
        (envelope[0] > boundsPadding || envelope[1] < -boundsPadding)
      )
        envelope = undefined;
      const low =
        cap || !envelope
          ? -boundsPadding
          : Math.max(-boundsPadding, envelope[0]);
      const high =
        cap || !envelope ? boundsPadding : Math.min(boundsPadding, envelope[1]);
      const halfRange = (high - low) / 2;
      const centerHeight = (high + low) / 2;
      const lateral = Math.max(-low, high);
      const tangent = lateral * Math.sin(Math.min(Math.PI / 2, angle));
      const expand = (box: OrientedBox) => {
        const {
          center,
          axes: [, , up],
        } = box;
        const shifted: OrientedBox = {
          ...box,
          center: [
            center[0] + up[0] * centerHeight,
            center[1] + up[1] * centerHeight,
            center[2] + up[2] * centerHeight,
          ],
        };
        return pad(shifted, cap ? lateral : tangent, halfRange);
      };
      const bounds = expand(patch.bounds);
      const description: SurfaceNode = {
        tile,
        bounds,
        surfaceBounds: expand(patch.surfaceBounds),
        occludee: boxOccludee(
          frame,
          bounds,
          Math.min(0, low) - patch.errors.chordSag,
        ),
        errors: patch.errors,
        geometricError: patch.geometricError,
      };
      if (!envelope) metadata.set(key, description, 256);
      return description;
    },
    extraBytes(patch) {
      const elevation = samples.get(patch);
      if (!elevation) return 0;
      let bytes = elevation.dem.heights.byteLength;
      for (const edge of elevation.adjacent.values()) bytes += edge.bytes;
      return bytes;
    },
    refresh(patch, preparation, lookup) {
      const elevation = samples.get(patch);
      if (!elevation) return;
      const adjacent = neighbors(patch.tile, lookup, elevation.adjacent);
      if (adjacent === elevation.adjacent) return;
      return {
        lane: "decode",
        async run(signal) {
          return {
            value: await prepare(
              patch.tile,
              { ...elevation, adjacent },
              preparation,
              signal,
            ),
          };
        },
      };
    },
    request(tile, preparation, lookup): LoadStage<SurfacePatch> {
      if (!covers(tile)) {
        return {
          lane: "decode",
          async run(signal) {
            return { value: await flat(tile, preparation, signal) };
          },
        };
      }
      const url = rasterTileUrl(source, tile);
      return {
        lane: "network",
        url,
        async run(signal) {
          const response = await readTileTransport(url, () =>
            fetch(url, { signal }),
          );
          if (!response.ok)
            throw new TileResponseError(
              "Elevation " + tileKey(tile),
              response.status,
            );
          const body = await readTileTransport(url, () => response.blob());
          return {
            next: {
              lane: "decode",
              async run(signal) {
                const elevation = await preparation.elevation(
                  {
                    blob: body,
                    tile,
                    size,
                    encoding: source.encoding,
                    noDataAlpha: source.noDataAlpha,
                  },
                  signal,
                );
                return {
                  value: await prepare(
                    tile,
                    {
                      serial: nextSerial++,
                      dem: elevation,
                      adjacent: neighbors(tile, lookup, new Map()),
                    },
                    preparation,
                    signal,
                  ),
                };
              },
            },
          };
        },
      };
    },
  };
};

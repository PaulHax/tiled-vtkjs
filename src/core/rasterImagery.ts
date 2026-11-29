import { WGS84_A } from "./ellipsoid";
import type { Vec3 } from "./geometry";
import { readRgbaTile } from "./imagePixels";
import { createLruCache } from "./lru";
import { finiteAbove, integerAtLeast } from "./numeric";
import { distanceToBox } from "./orientedBox";
import {
  projectToCssPx,
  projectedErrorCssPx,
  type SceneCamera,
} from "./sceneCamera";
import { retryTileResponse, TileResponseError } from "./tileResponse";
import type { SurfacePatch } from "./surfacePatch";
import type { SceneStreamedMemberContext } from "./streamedMember";
import {
  tileContains,
  tileKey,
  tileParent,
  tileRectangle,
  type GeodeticRectangle,
  type TileId,
} from "./webMercator";

export type RasterSource = {
  readonly template: string;
  readonly tileSize: number;
  readonly minZoom?: number;
  /** Geographic coverage in radians. Uncovered regions use lower layers. */
  readonly coverage?: GeodeticRectangle;
  /** Exact RGB value advertised by a source for missing pixels. */
  readonly noDataRgb?: readonly [number, number, number];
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

export const rasterTileUrl = (
  source: Pick<RasterSource, "template" | "scheme" | "matrixPrefix">,
  tile: TileId,
): string => {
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
  noDataRgb?: RasterSource["noDataRgb"],
): Promise<RasterImage> => {
  const data = await readRgbaTile(blob, size);
  const pixels = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const alpha =
      noDataRgb &&
      data[i] === noDataRgb[0] &&
      data[i + 1] === noDataRgb[1] &&
      data[i + 2] === noDataRgb[2]
        ? 0
        : data[i + 3]!;
    for (let channel = 0; channel < 3; channel += 1) {
      pixels[i + channel] = Math.round((data[i + channel]! * alpha) / 255);
    }
    pixels[i + 3] = alpha;
  }
  return { tile, size, pixels };
};

export const RASTER_GRID_SIDE = 4;
const RASTER_GRID_DEPTH = Math.log2(RASTER_GRID_SIDE);
export const MAX_RASTER_ZOOM = 30;

export type RasterSurface = Pick<SurfacePatch, "tile" | "surfaceBounds">;

export type VisibleRasterTile = (
  tile: TileId,
  patch: RasterSurface,
) => RasterSurface | undefined;

const targetCenter = (patch: RasterSurface, target: TileId): Vec3 => {
  const {
    center,
    axes: [east, north],
    halfExtents,
  } = patch.surfaceBounds;
  if (target.z <= patch.tile.z) return center;
  const span = 2 ** (target.z - patch.tile.z);
  const across =
    (2 * ((target.x + 0.5) / span - patch.tile.x) - 1) * halfExtents[0];
  const up =
    (1 - 2 * ((target.y + 0.5) / span - patch.tile.y)) * halfExtents[1];
  return [
    center[0] + across * east[0] + up * north[0],
    center[1] + across * east[1] + up * north[1],
    center[2] + across * east[2] + up * north[2],
  ];
};

/** The imagery cut can run ahead of or behind the geometry cut. */
const imageZoom = (
  patch: RasterSurface,
  camera: SceneCamera,
  distance: number,
  size: number,
  target: number,
  rule: RasterSource["levelRule"],
) => {
  const bounds = patch.surfaceBounds;
  const width = 2 * Math.max(bounds.halfExtents[0], bounds.halfExtents[1]);
  const projectedWidth = projectedErrorCssPx(camera, width, distance);
  const zoom = patch.tile.z + Math.log2(projectedWidth / (size * target));
  return rule === "nearest" ? Math.round(zoom) : Math.ceil(zoom);
};

const atZoom = (tile: TileId, z: number): TileId => {
  const span = 2 ** (tile.z - z);
  return { z, x: Math.floor(tile.x / span), y: Math.floor(tile.y / span) };
};

const fitRasterTargets = (
  tiles: readonly TileId[],
  minimumZoom: number,
  capacity: number,
  isAvailable: (key: string) => boolean,
): readonly TileId[] => {
  if (!tiles.length) return tiles;
  const anchors = new Map<string, TileId>();
  for (const tile of tiles) {
    const anchor = atZoom(tile, minimumZoom);
    const key = tileKey(anchor);
    if (isAvailable(key)) anchors.set(key, anchor);
  }
  const ideal = new Set(anchors.keys());
  for (const tile of tiles) ideal.add(tileKey(tile));
  if (ideal.size <= capacity || anchors.size >= capacity) return tiles;

  // Keep the focus at full resolution. Spend the remaining slots on tiles
  // that improve the most visible targets, including intermediate ancestors.
  const first = tiles[0]!;
  const selected = new Map(anchors).set(tileKey(first), first);
  type Candidate = { tile: TileId; regions: number[] };
  const candidates = new Map<string, Candidate>();
  const zooms = tiles.map((tile) =>
    tileContains(first, tile) ? first.z : minimumZoom,
  );
  for (const [region, tile] of tiles.entries()) {
    for (
      let candidate: TileId | undefined = tile;
      candidate && candidate.z > minimumZoom;
      candidate = tileParent(candidate)
    ) {
      const key = tileKey(candidate);
      if (selected.has(key) || !isAvailable(key)) continue;
      const group = candidates.get(key);
      if (group) group.regions.push(region);
      else candidates.set(key, { tile: candidate, regions: [region] });
    }
  }
  while (selected.size < capacity) {
    let choice: Candidate | undefined;
    let benefit = 0;
    for (const group of candidates.values()) {
      const score = group.regions.reduce(
        (total, region) => total + Math.max(0, group.tile.z - zooms[region]!),
        0,
      );
      if (score > benefit) {
        benefit = score;
        choice = group;
      }
    }
    if (!choice) break;
    const { tile, regions } = choice;
    const key = tileKey(tile);
    selected.set(key, tile);
    candidates.delete(key);
    for (const region of regions)
      zooms[region] = Math.max(zooms[region]!, tile.z);
  }
  return [...selected.values()];
};

export const createRasterImagery = (
  context: SceneStreamedMemberContext,
  source: RasterSource,
) => {
  const size = integerAtLeast("tileSize", source.tileSize, 1);
  const capacity = integerAtLeast("maximumTiles", source.maximumTiles, 1);
  const maxZoom = integerAtLeast("maxZoom", source.maxZoom, 0);
  const minZoom = integerAtLeast("minZoom", source.minZoom ?? 0, 0);
  const levelRule = source.levelRule ?? "at-most";
  const texelSize = finiteAbove(
    "targetTexelSize",
    source.targetTexelSize ?? 1,
    0,
  );
  if (maxZoom > MAX_RASTER_ZOOM || minZoom > maxZoom) {
    throw new RangeError("Invalid raster zoom range");
  }
  const zoomFor = (
    patch: RasterSurface,
    camera: SceneCamera,
    distance: number,
  ) => {
    const zoom = Math.min(
      maxZoom,
      imageZoom(
        patch,
        camera,
        distance,
        size,
        source.texelUnits === "device"
          ? texelSize / camera.devicePixelRatio
          : texelSize,
        levelRule,
      ),
    );
    // A regional layer begins at its native minimum scale. The global layer
    // provides the overview when that regional imagery would be undersampled.
    return source.coverage ? zoom : Math.max(minZoom, zoom);
  };
  const coverage = source.coverage;
  const coversTile = (tile: TileId): boolean => {
    if (!coverage) return true;
    const { west, south, east, north } = tileRectangle(tile);
    return (
      north > coverage.south &&
      south < coverage.north &&
      (coverage.west <= coverage.east
        ? east > coverage.west && west < coverage.east
        : east > coverage.west || west < coverage.east)
    );
  };
  const warm = createLruCache<string, RasterImage>({
    maxBytes: 16 * 1024 * 1024,
  });
  const active = new Map<string, RasterImage>();
  const unavailable = createLruCache<string, true>({ maxBytes: 4096 });
  let requestedTargets: readonly TileId[] = [];
  let demanded = new Map<string, TileId>();
  let snapshot: readonly RasterImage[] = [];
  let retained = new Map<string, RasterImage>();
  let targetTiles: readonly TileId[] = [];
  let retaining = false;
  let progress = 0;
  const publish = () => {
    const images = new Map<string, RasterImage>();
    const add = (key: string, image: RasterImage | undefined) => {
      if (image && images.size < capacity) images.set(key, image);
    };
    for (const [key, tile] of demanded)
      if (tile.z === minZoom) add(key, active.get(key));

    // The GPU protects the previously drawn cells until their replacements
    // can be sampled. Give ready targets a chance to reach it during a hold.
    for (const tile of targetTiles) {
      const key = tileKey(tile);
      add(key, active.get(key));
    }
    const missing = targetTiles.filter((tile) => !active.has(tileKey(tile)));
    for (const [key, image] of retained) {
      // A ready target in another part of the view cannot replace this image.
      if (
        retaining ||
        missing.some(
          (tile) =>
            tileContains(tile, image.tile) || tileContains(image.tile, tile),
        )
      )
        add(key, image);
    }
    for (const key of demanded.keys()) add(key, active.get(key));
    snapshot = [...images.values()];
  };

  const retainVisible = (patches: readonly RasterSurface[]) => {
    const oldTiles = new Set(patches.map(({ tile }) => tileKey(tile)));
    const coverage = new Set<string>();
    for (const { tile } of patches)
      for (
        let cursor: TileId | undefined = tile;
        cursor;
        cursor = tileParent(cursor)
      )
        coverage.add(tileKey(cursor));
    retained = new Map(
      snapshot.flatMap((image) => {
        const key = tileKey(image.tile);
        if (coverage.has(key)) return [[key, image]];
        let parent = tileParent(image.tile);
        while (parent && image.tile.z - parent.z <= RASTER_GRID_DEPTH) {
          if (oldTiles.has(tileKey(parent))) return [[key, image]];
          parent = tileParent(parent);
        }
        return [];
      }),
    );
  };

  const rebuildDemand = () => {
    const targets = requestedTargets;
    const usable = new Map<string, TileId>();
    for (let tile of targets) {
      while (unavailable.has(tileKey(tile))) {
        const parent = tileParent(tile);
        if (!parent || parent.z < minZoom) break;
        tile = parent;
      }
      const key = tileKey(tile);
      if (!unavailable.has(key)) usable.set(key, tile);
    }
    const planned = fitRasterTargets(
      [...usable.values()],
      minZoom,
      capacity,
      (key) => !unavailable.has(key),
    );
    demanded = new Map();
    const add = (tile: TileId) => {
      const key = tileKey(tile);
      if (demanded.size < capacity && !unavailable.has(key))
        demanded.set(key, tile);
    };
    for (const tile of targets) add(atZoom(tile, minZoom));
    for (const tile of planned) add(tile);
    targetTiles = planned.filter((tile) => demanded.has(tileKey(tile)));
    for (const tile of planned) {
      if (demanded.size >= capacity) break;
      let parent = tileParent(tile);
      while (parent && parent.z > minZoom) {
        const key = tileKey(parent);
        if (active.has(key) || warm.has(key)) {
          add(parent);
          break;
        }
        parent = tileParent(parent);
      }
    }
    for (const [key, image] of active) {
      if (demanded.has(key)) continue;
      active.delete(key);
      warm.set(key, image, image.pixels.byteLength);
    }
    const missing: string[] = [];
    for (const key of demanded.keys()) {
      if (active.has(key)) continue;
      const cached = retained.get(key) ?? warm.get(key);
      if (cached) {
        warm.delete(key);
        active.set(key, cached);
      } else {
        missing.push(key);
      }
    }
    requests.want(missing);
    publish();
  };

  const requests = context.memory.admission.createOwner({
    concurrency: context.memory.admission.capacity(),
    retryLimit: 2,
    shouldRetry: retryTileResponse,
    operation(key) {
      const tile = demanded.get(key)!;
      return {
        lane: "network",
        async start(signal) {
          const response = await fetch(rasterTileUrl(source, tile), { signal });
          if (!response.ok)
            throw new TileResponseError(`Raster ${key}`, response.status);
          const blob = await response.blob();
          return {
            next: {
              lane: "compute",
              async start() {
                return {
                  value: await decodeRasterImage(
                    blob,
                    tile,
                    size,
                    source.noDataRgb,
                  ),
                };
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
    onFailed(key, error) {
      if (
        error instanceof TileResponseError &&
        (error.status === 404 || error.status === 410)
      ) {
        unavailable.set(key, true, 1);
        rebuildDemand();
      }
      progress += 1;
      context.scheduleRender();
    },
    onChange: context.onWorkChange,
  });

  return {
    update(
      patches: readonly RasterSurface[],
      camera?: SceneCamera,
      finer: readonly RasterSurface[] = [],
      visibleRasterTile?: VisibleRasterTile,
    ) {
      retaining = finer.length > 0;
      if (camera) retainVisible(retaining ? finer : patches);
      else retained.clear();
      const visible = new Map<
        string,
        { tile: TileId; offset: number; distance: number }
      >();
      if (camera) {
        const [left, top, width, height] = camera.projection.viewport;
        const centerX = left + width / 2;
        const centerY = top + height / 2;
        for (const patch of patches) {
          const tile = patch.tile;
          const distance = distanceToBox(patch.surfaceBounds, camera.eye);
          const upper = tile.z + RASTER_GRID_DEPTH;
          if (minZoom > upper || !coversTile(tile)) continue;
          const zoom = Math.min(upper, zoomFor(patch, camera, distance));
          if (zoom < minZoom) continue;
          const addTarget = (target: TileId) => {
            if (
              !coversTile(target) ||
              (visibleRasterTile && !visibleRasterTile(target, patch))
            ) {
              return;
            }
            const key = tileKey(target);
            const point = projectToCssPx(camera, targetCenter(patch, target));
            const offset = point
              ? (point[0] - centerX) ** 2 + (point[1] - centerY) ** 2
              : Infinity;
            const previous = visible.get(key);
            if (
              !previous ||
              offset < previous.offset ||
              (offset === previous.offset && distance < previous.distance)
            ) {
              visible.set(key, { tile: target, offset, distance });
            }
          };
          if (zoom <= tile.z) {
            const divisor = 2 ** (tile.z - zoom);
            addTarget({
              z: zoom,
              x: Math.floor(tile.x / divisor),
              y: Math.floor(tile.y / divisor),
            });
          } else {
            const side = 2 ** (zoom - tile.z);
            for (let y = 0; y < side; y += 1) {
              for (let x = 0; x < side; x += 1) {
                const child = {
                  z: zoom,
                  x: tile.x * side + x,
                  y: tile.y * side + y,
                };
                if (levelRule === "nearest" || !visibleRasterTile) {
                  addTarget(child);
                  continue;
                }
                if (!coversTile(child)) continue;
                const footprint = visibleRasterTile(child, patch);
                if (!footprint) continue;
                // Perspective can put different parts of one patch at different
                // source scales. Request the level needed by each visible part.
                const localZoom = zoomFor(
                  footprint,
                  camera,
                  distanceToBox(footprint.surfaceBounds, camera.eye),
                );
                if (localZoom >= minZoom)
                  addTarget(atZoom(child, Math.min(zoom, localZoom)));
              }
            }
          }
        }
      }
      const targets = [...visible.values()].sort(
        (a, b) => a.offset - b.offset || a.distance - b.distance,
      );
      requestedTargets = targets.map(({ tile }) => tile);
      rebuildDemand();
    },
    finishTransition() {
      if (!retaining) return;
      retaining = false;
      publish();
    },
    images: () => snapshot,
    targets: () => targetTiles,
    needsSubdivision(patch: RasterSurface, camera: SceneCamera) {
      const zoom = zoomFor(
        patch,
        camera,
        distanceToBox(patch.surfaceBounds, camera.eye),
      );
      return (
        coversTile(patch.tile) &&
        zoom >= minZoom &&
        zoom > patch.tile.z + RASTER_GRID_DEPTH
      );
    },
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
      retained.clear();
      targetTiles = [];
      demanded.clear();
      unavailable.clear();
      requestedTargets = [];
      active.clear();
      warm.clear();
    },
  };
};

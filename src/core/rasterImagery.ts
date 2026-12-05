import { WGS84_A } from "./ellipsoid";
import { readRgbaTile } from "./imagePixels";
import { createLruCache } from "./lru";
import { finiteAbove, integerAtLeast } from "./numeric";
import { distanceToBox, type OrientedBox } from "./orientedBox";
import {
  cameraRight,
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
  const pixels = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < data.length; i += 4) {
    const alpha =
      noDataRgb &&
      data[i] === noDataRgb[0] &&
      data[i + 1] === noDataRgb[1] &&
      data[i + 2] === noDataRgb[2]
        ? 0
        : data[i + 3]!;
    if (alpha === 255) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      pixels[i + channel] = Math.round((data[i + channel]! * alpha) / 255);
    }
    pixels[i + 3] = alpha;
  }
  return { tile, size, pixels };
};

export const RASTER_GRID_SIDE = 4;
const RASTER_GRID_DEPTH = Math.log2(RASTER_GRID_SIDE);
const RESIDENT_PRIORITY = 1.25;
const COARSENING_MARGIN = 1.25;
export const MAX_RASTER_ZOOM = 30;

export type RasterSurface = Pick<SurfacePatch, "tile" | "surfaceBounds">;

export type VisibleRasterTile = (
  tile: TileId,
  patch: RasterSurface,
) => RasterSurface | undefined;

// Clip the box edges at the near plane before measuring the on-screen extent.
const visibleArea = (camera: SceneCamera, box: OrientedBox): number => {
  const {
    viewport: [, , width, height],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  const right = cameraRight(camera);
  const projectAxis = (axis: typeof right) => {
    const center = axis.reduce(
      (sum, value, i) => sum + value * (box.center[i]! - camera.eye[i]!),
      0,
    );
    const radius = box.axes.map(
      (basis, i) =>
        box.halfExtents[i]! *
        basis.reduce((sum, value, j) => sum + value * axis[j]!, 0),
    );
    return Array.from({ length: 8 }, (_, corner) =>
      radius.reduce(
        (sum, value, i) => sum + (corner & (1 << i) ? value : -value),
        center,
      ),
    );
  };
  const xs = projectAxis(right);
  const ys = projectAxis(camera.up);
  const depths = projectAxis(camera.forward);
  let left = width;
  let top = height;
  let rightEdge = 0;
  let bottom = 0;
  const include = (x: number, y: number, depth: number) => {
    const px = Math.max(0, Math.min(width, cx + (fx * x) / depth));
    const py = Math.max(0, Math.min(height, cy - (fy * y) / depth));
    left = Math.min(left, px);
    rightEdge = Math.max(rightEdge, px);
    top = Math.min(top, py);
    bottom = Math.max(bottom, py);
  };
  for (const [index, depth] of depths.entries()) {
    if (depth < camera.near) continue;
    include(xs[index]!, ys[index]!, depth);
    for (const bit of [1, 2, 4]) {
      const other = index ^ bit;
      const behind = depths[other]!;
      if (behind >= camera.near) continue;
      const fraction = (depth - camera.near) / (depth - behind);
      include(
        xs[index]! + fraction * (xs[other]! - xs[index]!),
        ys[index]! + fraction * (ys[other]! - ys[index]!),
        camera.near,
      );
    }
  }
  return Math.max(0, rightEdge - left) * Math.max(0, bottom - top);
};

type RasterTarget = {
  tile: TileId;
  area: number;
  distance: number;
  keepFiner: boolean;
};

const byVisibility = (a: RasterTarget, b: RasterTarget): number =>
  b.area - a.area || a.distance - b.distance;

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
  regions: readonly RasterTarget[],
  minimumZoom: number,
  capacity: number,
  isAvailable: (key: string) => boolean,
  isRetained: (key: string) => boolean,
): readonly TileId[] => {
  const tiles = regions.map(({ tile }) => tile);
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

  // Keep the largest visible region at full resolution. Spend the remaining
  // slots on reducing the resolution deficit across the viewport.
  const weight = (key: string) => (isRetained(key) ? RESIDENT_PRIORITY : 1);
  const detail = regions.filter(({ tile }) => tile.z > minimumZoom);
  const first = detail.reduce((best, region) =>
    region.area * weight(tileKey(region.tile)) >
    best.area * weight(tileKey(best.tile))
      ? region
      : best,
  ).tile;
  const selected = new Map(anchors).set(tileKey(first), first);
  type Candidate = {
    tile: TileId;
    regions: number[];
    weight: number;
    score: number;
  };
  const candidates = new Map<string, Candidate>();
  const groupsByRegion = regions.map(() => [] as Candidate[]);
  const areas = regions.map(({ area }) => Math.max(1, area));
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
      let group = candidates.get(key);
      if (!group) {
        group = {
          tile: candidate,
          regions: [],
          // Give an overlapping image a small advantage over a fresh upload.
          weight: weight(key),
          score: 0,
        };
        candidates.set(key, group);
      }
      group.regions.push(region);
      groupsByRegion[region]!.push(group);
    }
  }
  const updateScore = (group: Candidate) => {
    group.score =
      group.weight *
      group.regions.reduce(
        (total, region) =>
          total + areas[region]! * Math.max(0, group.tile.z - zooms[region]!),
        0,
      );
  };
  for (const group of candidates.values()) updateScore(group);
  const affected = new Set<Candidate>();
  while (selected.size < capacity) {
    let choice: Candidate | undefined;
    let benefit = 0;
    for (const group of candidates.values()) {
      if (group.score > benefit) {
        benefit = group.score;
        choice = group;
      }
    }
    if (!choice) break;
    const { tile, regions: covered } = choice;
    const key = tileKey(tile);
    selected.set(key, tile);
    candidates.delete(key);
    // Only candidates sharing an improved region have a new marginal benefit.
    affected.clear();
    for (const region of covered) {
      if (zooms[region]! >= tile.z) continue;
      zooms[region] = tile.z;
      for (const group of groupsByRegion[region]!) affected.add(group);
    }
    for (const group of affected) updateScore(group);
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
    texelScale = 1,
  ) => {
    const targetMaxZoom = Math.max(
      minZoom,
      maxZoom - Math.max(0, Math.floor(Math.log2(texelScale))),
    );
    const zoom = Math.min(
      targetMaxZoom,
      imageZoom(
        patch,
        camera,
        distance,
        size,
        (texelSize * texelScale) /
          (source.texelUnits === "device" ? camera.devicePixelRatio : 1),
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
  let requestedTargets = new Map<string, RasterTarget>();
  let demanded = new Map<string, TileId>();
  let snapshot: readonly RasterImage[] = [];
  let retained = new Map<string, RasterImage>();
  let targetTiles: readonly TileId[] = [];
  let retaining = false;
  let retainingDetail = false;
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
    if (!requestedTargets.size) retained.clear();
    for (const [key, image] of retained) {
      // A ready target in another part of the view cannot replace this image.
      const parent = tileParent(image.tile);
      if (
        retaining ||
        retainingDetail ||
        // With room in the atlas, keep one extra level through a small zoom-out.
        (parent && requestedTargets.get(tileKey(parent))?.keepFiner) ||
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
        while (parent) {
          if (oldTiles.has(tileKey(parent))) return [[key, image]];
          parent = tileParent(parent);
        }
        return [];
      }),
    );
  };

  const rebuildDemand = () => {
    const usable = new Map<string, RasterTarget>();
    for (const target of requestedTargets.values()) {
      let { tile } = target;
      while (unavailable.has(tileKey(tile))) {
        const parent = tileParent(tile);
        if (!parent || parent.z < minZoom) break;
        tile = parent;
      }
      const key = tileKey(tile);
      if (unavailable.has(key)) continue;
      const prior = usable.get(key);
      usable.set(key, {
        tile,
        area: target.area + (prior?.area ?? 0),
        distance: Math.min(target.distance, prior?.distance ?? Infinity),
        keepFiner: target.keepFiner || (prior?.keepFiner ?? false),
      });
    }
    const planned = fitRasterTargets(
      [...usable.values()].sort(byVisibility),
      minZoom,
      capacity,
      (key) => !unavailable.has(key),
      (key) => retained.has(key),
    );
    demanded = new Map();
    const add = (tile: TileId) => {
      const key = tileKey(tile);
      if (demanded.size < capacity && !unavailable.has(key))
        demanded.set(key, tile);
    };
    for (const { tile } of requestedTargets.values())
      add(atZoom(tile, minZoom));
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
      detailScale = 1,
    ) {
      retaining = finer.length > 0;
      retainingDetail = detailScale > 1;
      if (camera) retainVisible(retaining ? finer : patches);
      else retained.clear();
      const visible = new Map<string, RasterTarget>();
      if (camera) {
        for (const patch of patches) {
          const tile = patch.tile;
          const distance = distanceToBox(patch.surfaceBounds, camera.eye);
          const upper = tile.z + RASTER_GRID_DEPTH;
          if (minZoom > upper || !coversTile(tile)) continue;
          const zoom = Math.min(
            upper,
            zoomFor(patch, camera, distance, detailScale),
          );
          if (zoom < minZoom) continue;
          const addTarget = (target: TileId, region: RasterSurface) => {
            if (!coversTile(target)) return;
            const key = tileKey(target);
            const previous = visible.get(key);
            const distance = distanceToBox(region.surfaceBounds, camera.eye);
            visible.set(key, {
              tile: target,
              area:
                (previous?.area ?? 0) +
                visibleArea(camera, region.surfaceBounds),
              distance: Math.min(previous?.distance ?? Infinity, distance),
              keepFiner:
                (previous?.keepFiner ?? false) ||
                (levelRule === "at-most" &&
                  zoomFor(
                    region,
                    camera,
                    distance,
                    detailScale / COARSENING_MARGIN,
                  ) > target.z),
            });
          };
          if (zoom <= tile.z) {
            addTarget(atZoom(tile, zoom), patch);
            continue;
          }
          const side = 2 ** (zoom - tile.z);
          for (let y = 0; y < side; y += 1) {
            for (let x = 0; x < side; x += 1) {
              const child = {
                z: zoom,
                x: tile.x * side + x,
                y: tile.y * side + y,
              };
              if (!coversTile(child)) continue;
              const footprint = visibleRasterTile
                ? visibleRasterTile(child, patch)
                : patch;
              if (!footprint) continue;
              // Perspective can put different parts of one patch at different
              // source scales. Request the level needed by each visible part.
              const localZoom =
                levelRule === "nearest" || !visibleRasterTile
                  ? zoom
                  : zoomFor(
                      footprint,
                      camera,
                      distanceToBox(footprint.surfaceBounds, camera.eye),
                      detailScale,
                    );
              if (localZoom >= minZoom)
                addTarget(atZoom(child, Math.min(zoom, localZoom)), footprint);
            }
          }
        }
      }
      requestedTargets = new Map(
        [...visible].sort(([, a], [, b]) => byVisibility(a, b)),
      );
      rebuildDemand();
    },
    finishTransition() {
      if (!retaining) return;
      retaining = false;
      publish();
    },
    images: () => snapshot,
    targets: () => targetTiles,
    needsSubdivision(
      patch: RasterSurface,
      camera: SceneCamera,
      detailScale = 1,
    ) {
      const zoom = zoomFor(
        patch,
        camera,
        distanceToBox(patch.surfaceBounds, camera.eye),
        detailScale,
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
      requestedTargets.clear();
      active.clear();
      warm.clear();
    },
  };
};

import { TileAttemptsExhausted } from "../core/retryPolicy";
import { boxOccludee, isBelowHorizon } from "../core/horizon";
import {
  boxIntersectsPlanes,
  distanceToBox,
  type OrientedBox,
} from "../core/orientedBox";
import { createDerivedOverlay } from "./imageryOverlay";
import type {
  DecodedImageryTile,
  GeneratedImagerySource,
  ImagerySource,
  ImageryTile,
} from "./imagery";
import { rasterTileUrl, type RasterSource } from "./rasterImagery";
import {
  cullingPlanes,
  projectedErrorCssPx,
  type SceneCamera,
} from "../core/sceneCamera";
import { WGS84_A } from "../core/ellipsoid";
import {
  sceneToGeodetic,
  sceneToEcef,
  sceneUp,
  type SceneFrame,
} from "../core/sceneFrame";
import type { LoadStage } from "../core/stream/loadStages";
import { selectionRequestRank } from "../core/stream/requestPriority";
import type { ResourcePipeline } from "../core/stream/resourcePipeline";
import {
  compareWantedCoarseFirst,
  type SelectedNode,
  type SelectionEngine,
  type StreamNode,
} from "../core/stream/selectionEngine";
import { createTileData, type TileDemand } from "../core/stream/tileData";
import {
  createOverlayPyramid,
  partialRegions,
  REGIONAL_ZOOM,
  requestedTiles,
  type OverlayLayer,
  type OverlayRegion,
  type OverlayTiles,
} from "./overlayPyramid";
import type { SceneStreamedMember } from "../core/streamedMember";
import {
  createSurfaceCut,
  targetTexelsPerCssPixel,
  nominalTileCssPixels,
  shownTileCssPixels,
  rasterCovers,
  surfaceDescription,
  type SurfaceNode,
  type HeightEnvelope,
} from "./surfaceCut";
import { adjacentHeights } from "./terrainFill";
import {
  DEFAULT_SEGMENTS,
  describeFlatPatch,
  samplePatchHeights,
  patchReferenceHeight,
  patchSkirtDepth,
  tessellatePatch,
  type PatchOptions,
  type SurfacePatch,
} from "./surfacePatch";
import {
  chainLevelBelow,
  geometryLevel,
  MAXIMUM_SHIFT,
  isChainLevel,
  hasWindowTriangle,
  priorHeight,
  windowBounds,
  windowHeightRange,
} from "./surfaceGround";
import {
  createSurfacePreparation,
  type SurfacePreparation,
} from "./surfacePreparation";
import { readTileBody } from "../core/tileResponse";
import type { Vec3 } from "../core/geometry";
import { dot } from "../core/vec3";
import { groundRay, imageryTileWithFalloff } from "./imageryFalloff";
import {
  keyAtZoom,
  tileContaining,
  latitudeToMercatorY,
  parseTileKey,
  tileKey,
  tileParent,
  type TileId,
} from "../core/webMercator";

type SurfacePatchLookup = (tile: TileId) => SurfacePatch | undefined;

export type SurfaceGeometrySource = {
  readonly maxZoom?: number;
  describe(mapTile: TileId, envelope: HeightEnvelope): SurfaceNode;
  /**
   * Build curved fallback ground immediately from a parent and a height
   * estimate in meters.
   */
  provisional(
    tile: TileId,
    from: SurfacePatch | undefined,
    previousValue: number,
    failed?: boolean,
  ): SurfacePatch;
  request(
    tile: TileId,
    preparation: SurfacePreparation,
    lookup?: SurfacePatchLookup,
  ): LoadStage<SurfacePatch>;
  /** A decoded grid may still await a rebuild from newly resident heights. */
  current?(patch: SurfacePatch, lookup: SurfacePatchLookup): boolean;
  /** Earliest time to request an incomplete grid again, in performance.now() units. */
  refreshAt?(patch: SurfacePatch): number | undefined;
  refresh?(
    patch: SurfacePatch,
    preparation: SurfacePreparation,
    lookup: SurfacePatchLookup,
  ): LoadStage<SurfacePatch> | undefined;
  extraBytes?(patch: SurfacePatch): number;
};

export type SurfaceMemberOptions = {
  readonly member?: string;
  readonly frame: SceneFrame;
  readonly geometry?: PatchOptions;
  readonly source?: SurfaceGeometrySource;
  readonly rasterLayers?: readonly ImagerySource[];
  /** Release layer data on eviction. */
  readonly releaseImagery?: (mapLayer: number, payload: unknown) => void;
  readonly maximumErrorCssPx?: number;
  /**
   * Falloff beyond the camera focus, in imagery levels per halving of the
   * nadir cosine. Defaults to 1.65. Zero keeps uniform density.
   */
  readonly farImageryFalloff?: number;
  readonly maximumPatches?: number;
  readonly maximumZoom?: number;
  readonly maximumDataZoom?: number;
  readonly onError?: (error: unknown) => void;
};

export type SurfaceDraw = Readonly<{
  tile: TileId;
  /** May span several tiles. */
  patch: SurfacePatch;
  /** Includes skirts along local up at tile center. */
  bounds: OrientedBox;
  /** Meters below the edge. */
  skirt: number;
}>;

const skirtOf = (surfacePatch: SurfacePatch) =>
  patchSkirtDepth(surfacePatch.errors.data, surfacePatch.errors.chordSag);

export const patchDraw = (surfacePatch: SurfacePatch): SurfaceDraw => ({
  tile: surfacePatch.tile,
  patch: surfacePatch,
  bounds: surfacePatch.bounds,
  skirt: skirtOf(surfacePatch),
});

/** Load fallback grids before leaves. */
const chainPriority = (localZ: number) => 2 + 1 / (1 + localZ);

// Rank by projected width and proximity to the camera axis. Use the
// surface extent so a deep skirt cannot inflate a tile's importance.
const imageryWeight = (
  camera: SceneCamera,
  bounds: OrientedBox,
  offset: number,
) => {
  const [width, height] = camera.viewportCssPx;
  const radius = Math.max(bounds.halfExtents[0], bounds.halfExtents[1]);
  const distance = Math.hypot(
    bounds.center[0] - camera.eye[0],
    bounds.center[1] - camera.eye[1],
    bounds.center[2] - camera.eye[2],
  );
  const pixels = projectedErrorCssPx(camera, radius, distance);
  const fromCenter = projectedErrorCssPx(camera, offset, 1);
  const weight = pixels / (Math.min(width, height) / 4 + fromCenter);
  return weight / (1 + weight);
};

// During a pullback the ground below the eye moves into the foreground.
// Estimate its next imagery level at the current focus distance.
const pullbackTile = (
  frame: SceneFrame,
  view: SceneCamera,
  previous: SceneCamera | undefined,
  source: ImagerySource,
) => {
  if (
    view.far !== undefined ||
    source.kind === "generated" ||
    !view.focusDistance ||
    !previous?.focusDistance ||
    view.focusDistance <= previous.focusDistance * 1.0001
  )
    return;
  const { longitude, latitude } = sceneToGeodetic(frame, view.eye);
  const width = 2 * Math.PI * WGS84_A * Math.cos(latitude);
  const projected = projectedErrorCssPx(view, width, view.focusDistance);
  const density = targetTexelsPerCssPixel(source, view.devicePixelRatio);
  const z = Math.min(
    source.maxZoom,
    Math.floor(Math.log2((projected * density) / source.tileSize)),
  );
  if (z >= (source.minZoom ?? 0)) return tileContaining(longitude, latitude, z);
};

/** Drape from cache only. */
const reuseImagery = (
  areas: Map<string, OverlayRegion>,
  lookupKey: string,
  mapTile: TileId,
) => {
  if (!areas.has(lookupKey))
    areas.set(lookupKey, { tile: mapTile, request: false });
};

/** Skirt depth when error is unknown. */
const DEFAULT_SKIRT = 1000;

export type SurfaceDrawSet = {
  readonly drawn: readonly SurfaceDraw[];
  readonly visited: number;
  readonly rasterLayers: readonly (readonly ImageryTile[])[];
  readonly rasterPending: boolean;
};

export type SurfaceMember = SceneStreamedMember<SurfaceDrawSet> & {
  readonly engine: SelectionEngine;
  residentReferenceHeight(
    longitude: number,
    latitude: number,
  ): { height: number; zoom: number } | undefined;
  setRasterSource(layer: number, source: RasterSource): void;
  resetCameraHistory(): void;
};

const empty: SurfaceDrawSet = {
  drawn: [],
  visited: 0,
  rasterLayers: [],
  rasterPending: false,
};
const root = { z: 0, x: 0, y: 0 };
const patchBytes = (patch: SurfacePatch) =>
  patch.offsets.byteLength +
  patch.scenePositions.byteLength +
  patch.heights.byteLength +
  (patch.validHeights?.byteLength ?? 0) +
  (patch.renderedPositions?.byteLength ?? 0);

export const createSurfaceMember = (
  context: {
    readonly resources: ResourcePipeline;
    readonly scheduleRender: () => void;
    readonly patchLimit?: () => number | undefined;
  },
  options: SurfaceMemberOptions,
): SurfaceMember => {
  const { resources } = context;
  const reportNetworkFailure = (error: unknown) => {
    if (error instanceof TileAttemptsExhausted) options.onError?.(error);
  };
  const source = options.source;
  const preparation = createSurfacePreparation();
  const maximumPatches = options.maximumPatches ?? 384;
  const maximumZoom = options.maximumZoom ?? 22;
  const dataLimit = options.maximumDataZoom ?? source?.maxZoom ?? maximumZoom;
  const fallbackZoom = chainLevelBelow(dataLimit, dataLimit) ?? 0;
  if (maximumZoom - fallbackZoom > MAXIMUM_SHIFT)
    throw new RangeError(
      `maximumZoom ${maximumZoom} requires more than ${MAXIMUM_SHIFT} levels`,
    );
  const rasterSources = [...(options.rasterLayers ?? [])];
  let camera: SceneCamera | undefined;
  let active = true;
  let disposed = false;
  let changed = true;
  let progress = 0;
  let preparedFrame = 0;
  let lastScaleTime = 0;
  let refineAt = 0;
  let zooming = false;
  let previousView: SceneCamera | undefined;
  let pullbackFrom: SceneCamera | undefined;
  let selection = empty;

  const invalidate = () => {
    progress += 1;
    changed = true;
    cut.engine.invalidate();
    context.scheduleRender();
  };

  const lookup: SurfacePatchLookup = (tile) => geometry.get(tileKey(tile));
  const current = (tile: TileId) => {
    const patch = lookup(tile);
    return patch && source?.current?.(patch, lookup) !== false
      ? patch
      : undefined;
  };
  const geometry = createTileData<SurfacePatch>({
    resources,
    member: options.member,
    onError: reportNetworkFailure,
    change: invalidate,
    byteLength: (patch) =>
      patchBytes(patch) + (source?.extraBytes?.(patch) ?? 0),
    stage(key): LoadStage<SurfacePatch> {
      const tile = parseTileKey(key);
      if (source) return source.request(tile, preparation, lookup);
      return {
        lane: "decode",
        async run(signal) {
          const { height, ...geometryOptions } = options.geometry ?? {};
          const heights =
            height &&
            samplePatchHeights(
              tile,
              geometryOptions.segments ?? DEFAULT_SEGMENTS,
              height,
            );
          return {
            value: await preparation.patch(
              {
                frame: options.frame,
                tile,
                options: geometryOptions,
                heights,
              },
              signal,
            ),
          };
        },
      };
    },
  });
  const geometryLevelOf = (localZ: number) =>
    source ? geometryLevel(localZ, dataLimit, maximumZoom) : localZ;
  const geometryTile = (mapTile: TileId) =>
    keyAtZoom(mapTile, geometryLevelOf(mapTile.z));
  const geometryKey = (mapTile: TileId) => tileKey(geometryTile(mapTile));

  const chainTileOf = (mapTile: TileId) => {
    const level = chainLevelBelow(mapTile.z, dataLimit);
    return level === undefined ? undefined : keyAtZoom(mapTile, level);
  };
  // Failed ancestors leave their stand-ins available for refinement.
  const chainSettled = (tile: TileId) => {
    for (
      let level: TileId | undefined = tile;
      level;
      level = chainTileOf(level)
    ) {
      const state = geometry.state(tileKey(level));
      if (state !== "ready" && state !== "failed") return false;
    }
    return true;
  };
  const allowsFallback = (tile: TileId) => tile.z === 0 || tile.z < dataLimit;
  const provisionalPatches = new Map<
    string,
    {
      readonly patch: SurfacePatch;
      readonly from: SurfacePatch | undefined;
      readonly prior: number;
      readonly failed: boolean;
    }
  >();
  const usedFallbackKeys = new Set<string>();
  let previousValue = options.frame.origin.height;
  // Refresh on parent replacement or when the estimate moves beyond a quarter
  // of the error.
  const provisionalPatch = (mapTile: TileId): SurfacePatch => {
    const key = tileKey(mapTile);
    usedFallbackKeys.add(key);
    const cachedFallback = provisionalPatches.get(key);
    const failed = geometry.state(key) === "failed";
    const parentTile = chainTileOf(mapTile);
    const from = parentTile && groundOf(parentTile).patch;
    if (
      cachedFallback &&
      (!source ||
        (cachedFallback.failed === failed &&
          cachedFallback.from === from &&
          Math.abs(cachedFallback.prior - previousValue) <=
            cachedFallback.patch.errors.data / 4))
    )
      return cachedFallback.patch;
    const surfacePatch = source
      ? source.provisional(mapTile, from, previousValue, failed)
      : tessellatePatch(options.frame, mapTile, options.geometry);
    provisionalPatches.set(key, {
      patch: surfacePatch,
      from,
      prior: previousValue,
      failed,
    });
    return surfacePatch;
  };
  type Ground = {
    readonly patch: SurfacePatch;
    readonly provisional: boolean;
  };
  /**
   * Only the finest level can lack a fallback grid, so at most one parent
   * lookup is needed.
   */
  const groundOf = (begin: TileId): Ground => {
    for (let it: TileId | undefined = begin; it; it = chainTileOf(it)) {
      const cacheKey = tileKey(it);
      // After initial coverage, a broader overview need not delay an
      // intermediate grid whose elevation samples are already current.
      if (chainSettled(root)) {
        const own = current(it);
        if (own) {
          geometry.use(cacheKey);
          return { patch: own, provisional: false };
        }
      }
      if (allowsFallback(it))
        return { patch: provisionalPatch(it), provisional: !chainSettled(it) };
    }
    throw new Error("No terrain grid covers the root");
  };
  // Resolve each shared height source once per pass.
  const groundByAncestor = new Map<string, Ground>();
  const groundOfTile = (tile: TileId) => {
    const ancestor = chainTileOf(tile) ?? tile;
    const key = tileKey(ancestor);
    let ground = groundByAncestor.get(key);
    if (!ground) {
      ground = groundOf(ancestor);
      groundByAncestor.set(key, ground);
    }
    return ground;
  };
  /** Query skirt depth without pinning a grid. */
  const skirtByTile = new Map<string, number>();
  const groundSkirt = (begin: TileId): number => {
    const cacheKey = tileKey(begin);
    let skirt = skirtByTile.get(cacheKey);
    if (skirt !== undefined) return skirt;
    skirt = DEFAULT_SKIRT;
    for (let it: TileId | undefined = begin; it; it = chainTileOf(it)) {
      const levelKey = tileKey(it);
      const ground = chainSettled(it)
        ? (geometry.get(levelKey) ?? provisionalPatches.get(levelKey)?.patch)
        : undefined;
      if (ground) {
        skirt = skirtOf(ground);
        break;
      }
      if (allowsFallback(it)) break;
    }
    skirtByTile.set(cacheKey, skirt);
    return skirt;
  };
  const edgeNeighbours = ({
    z: tileZ,
    x: tileX,
    y: tileY,
  }: TileId): TileId[] => {
    const count = 2 ** tileZ;
    return [
      { z: tileZ, x: (tileX + count - 1) % count, y: tileY },
      { z: tileZ, x: (tileX + 1) % count, y: tileY },
      ...(tileY > 0 ? [{ z: tileZ, x: tileX, y: tileY - 1 }] : []),
      ...(tileY < count - 1 ? [{ z: tileZ, x: tileX, y: tileY + 1 }] : []),
    ];
  };
  // Share inferred grids across imagery tiles, retaining only visible fills.
  type Fill = {
    parent: SurfacePatch;
    neighbors: SurfacePatch[];
    patch?: SurfacePatch;
  };
  let fills = new Map<string, Fill>();
  let nextFills = new Map<string, Fill>();
  const adjacentGrid = (tile: TileId, parent: SurfacePatch) => {
    const key = tileKey(tile);
    const active = nextFills.get(key);
    if (active?.parent === parent) return active.patch;
    const neighbors = edgeNeighbours(tile)
      .map(current)
      .filter((p): p is SurfacePatch => !!p);
    const cached = fills.get(key);
    if (
      cached?.parent === parent &&
      cached.neighbors.length === neighbors.length &&
      neighbors.every((patch, i) => cached.neighbors[i] === patch)
    ) {
      nextFills.set(key, cached);
      return cached.patch;
    }
    const fill: Fill = { parent, neighbors };
    nextFills.set(key, fill);
    if (!neighbors.length) return;
    const grid = adjacentHeights(tile, neighbors, parent);
    if (!grid) return;
    const { heights, validHeights } = grid;
    const { segments, exaggeration, errors } = neighbors[0]!;
    let i = 0;
    fill.patch = {
      ...tessellatePatch(options.frame, tile, {
        segments,
        exaggeration,
        dataError: errors.data,
        height: () => heights[i++]!,
      }),
      validHeights,
    };
    return fill.patch;
  };

  // A measured child can be ready while a coarser request is still in flight.
  const displayedPatch = (tile: TileId, terrain: Ground) => {
    // The root anchors the initial switch from estimated to measured ground.
    if (terrain.provisional && !chainSettled(root)) return terrain.patch;
    const baseValue = geometryTile(tile);
    const preferred = current(baseValue) ?? current(tile);
    if (preferred && hasWindowTriangle(preferred, tile)) return preferred;
    let fallback = preferred ?? terrain.patch;
    for (
      let it = tileParent(baseValue);
      !preferred && it && it.z > terrain.patch.tile.z;
      it = tileParent(it)
    ) {
      const patch = current(it);
      if (patch) {
        fallback = patch;
        break;
      }
    }
    if (source) {
      for (
        let it: TileId | undefined = baseValue;
        it && it.z > 1 && it.z >= fallback.tile.z;
        it = tileParent(it)
      ) {
        if (it.z === fallback.tile.z && hasWindowTriangle(fallback, it)) break;
        const fill = adjacentGrid(it, fallback);
        if (fill) return fill;
      }
    }
    return fallback;
  };
  const selectGrid = (tile: TileId) => {
    const terrain = groundOfTile(tile);
    const skirtDepth = Math.max(
      terrain.provisional ? DEFAULT_SKIRT : skirtOf(terrain.patch),
      ...edgeNeighbours(tile).map((neighbour) =>
        groundSkirt(chainTileOf(neighbour) ?? neighbour),
      ),
    );
    return { patch: displayedPatch(tile, terrain), skirt: skirtDepth };
  };
  const patchWindows = new WeakMap<SurfacePatch, Map<string, OrientedBox>>();
  const boundsOf = (
    surfacePatch: SurfacePatch,
    mapTile: TileId,
    skirt: number,
  ) => {
    let byTile = patchWindows.get(surfacePatch);
    if (!byTile) patchWindows.set(surfacePatch, (byTile = new Map()));
    const key = tileKey(mapTile) + "/" + skirt;
    let extent = byTile.get(key);
    if (!extent) {
      extent = windowBounds(options.frame, surfacePatch, mapTile, skirt);
      byTile.set(key, extent);
    }
    return extent;
  };
  // Reuse draw objects while grid and skirt match.
  let drawList = new Map<string, SurfaceDraw>();
  let newDraws = new Map<string, SurfaceDraw>();
  const drawFor = (mapTile: TileId): SurfaceDraw => {
    const key = tileKey(mapTile);
    const { patch, skirt } = selectGrid(mapTile);
    let draw = newDraws.get(key) ?? drawList.get(key);
    if (draw?.patch !== patch || draw.skirt !== skirt)
      draw = {
        tile: mapTile,
        patch,
        bounds: boundsOf(patch, mapTile, skirt),
        skirt,
      };
    newDraws.set(key, draw);
    geometry.use(tileKey(patch.tile));
    return draw;
  };
  const overlayTiles = (inputSource: ImagerySource): OverlayTiles => ({
    preview: inputSource.kind !== "generated",
    minZoom: inputSource.minZoom,
    maxZoom: inputSource.maxZoom,
    maximumTiles: inputSource.maximumTiles,
    covers: (mapTile) => rasterCovers(inputSource, mapTile),
  });
  const rasterLayer = (
    inputSource: RasterSource,
  ): OverlayLayer<ImageryTile> => {
    const attributions = inputSource.attribution
      ? [inputSource.attribution]
      : undefined;
    return {
      tiles: overlayTiles(inputSource),
      open: requestedTiles<DecodedImageryTile>(
        (key, mapTile) => {
          const href = rasterTileUrl(inputSource, mapTile);
          return {
            lane: "network",
            cancelWhenUnused: true,
            url: href,
            async run(abortSignal) {
              const blob = await readTileBody(
                href,
                "Imagery " + key,
                abortSignal,
                (reply) => reply.blob(),
              );
              return {
                next: {
                  lane: "decode",
                  async run(abortSignal) {
                    const inputValue = await preparation.raster(
                      {
                        blob,
                        tile: mapTile,
                        size: inputSource.tileSize,
                        noDataRgb: inputSource.noDataRgb,
                      },
                      abortSignal,
                    );
                    return {
                      value: { ...inputValue, attributions },
                    };
                  },
                },
              };
            },
          };
        },
        (bitmap) => bitmap.pixels.byteLength,
      ),
    };
  };
  const residentReferenceHeight = (lon: number, lat: number) => {
    const x = (lon + Math.PI) / (2 * Math.PI);
    const tileY = Math.max(0, Math.min(1, latitudeToMercatorY(lat)));
    for (let zoomLevel = maximumZoom; zoomLevel >= 0; zoomLevel -= 1) {
      const count = 2 ** zoomLevel;
      const surfacePatch = current({
        z: zoomLevel,
        x: Math.min(count - 1, Math.floor(x * count)),
        y: Math.min(count - 1, Math.floor(tileY * count)),
      });
      if (!surfacePatch) continue;
      const height = patchReferenceHeight(surfacePatch, x, tileY);
      if (height !== undefined) return { height, zoom: zoomLevel };
    }
  };
  const shownNow = (currentView: SceneCamera, mapTile: TileId) =>
    shownTileCssPixels(
      options.frame,
      currentView,
      mapTile,
      (lon, lat) => residentReferenceHeight(lon, lat)?.height,
    );
  // Size imagery at its closest patch. Leave fallback images at their cached
  // size.
  const drapedWidths: Map<string, number>[] = [];
  const measureTileWidths = (
    currentView: SceneCamera,
    inputSource: ImagerySource,
    draped: readonly { readonly patch: TileId; readonly tile: TileId }[],
  ) => {
    const dimensions = new Map<string, number>();
    for (const { patch: surfacePatch, tile: mapTile } of draped) {
      const size = shownNow(currentView, surfacePatch);
      if (size === undefined) continue;
      const own = keyAtZoom(mapTile, inputSource.maxZoom);
      const cacheKey = tileKey(own);
      const shown = size * 2 ** (surfacePatch.z - own.z);
      dimensions.set(cacheKey, Math.max(dimensions.get(cacheKey) ?? 0, shown));
    }
    return dimensions;
  };
  const customLayer = (
    inputSource: GeneratedImagerySource,
    itemIndex: number,
  ): OverlayLayer<ImageryTile> => ({
    tiles: overlayTiles(inputSource),
    open: (ctx) =>
      createDerivedOverlay(
        inputSource,
        ctx,
        (payload) => options.releaseImagery?.(itemIndex, payload),
        (mapTile) =>
          nominalTileCssPixels(
            rasterSources,
            mapTile,
            camera?.devicePixelRatio ?? 1,
            inputSource,
          ),
        (tile) => drapedWidths[itemIndex]?.get(tileKey(tile)),
      ),
  });
  const imageryLayer = (inputSource: ImagerySource, layerIndex: number) =>
    inputSource.kind === "generated"
      ? customLayer(inputSource, layerIndex)
      : rasterLayer(inputSource);
  const stopPressure = resources.onCachePressure(invalidate);
  const overlays = rasterSources.map((inputSource, itemIndex) =>
    createOverlayPyramid(
      {
        resources,
        member: options.member,
        onError: reportNetworkFailure,
        change: invalidate,
      },
      imageryLayer(inputSource, itemIndex),
    ),
  );

  const elevationRanges = new WeakMap<
    SurfacePatch,
    Map<string, ReturnType<typeof windowHeightRange>>
  >();
  /** Only measured grids need a margin for unresolved elevation. */
  const envelopeOf = (mapTile: TileId): HeightEnvelope => {
    const terrain = groundOfTile(mapTile);
    const surfacePatch = displayedPatch(mapTile, terrain);
    let byTile = elevationRanges.get(surfacePatch);
    if (!byTile) elevationRanges.set(surfacePatch, (byTile = new Map()));
    const key = tileKey(mapTile);
    let interval = byTile.get(key);
    if (!interval) {
      interval = windowHeightRange(surfacePatch, mapTile);
      byTile.set(key, interval);
    }
    return {
      ...interval,
      margin: terrain.provisional ? 0 : terrain.patch.errors.data,
    };
  };
  const finerCoverage = new Set<string>();
  let awaitingReplacement = false;
  let lastCompleteDemand: ReadonlyMap<string, TileDemand> = new Map();
  const lastCompleteRegions: {
    limited: boolean;
    targets: Map<string, OverlayRegion>;
  }[] = [];
  const distanceFalloff = options.farImageryFalloff ?? 1.65;
  let downCamera: SceneCamera | undefined;
  let down: Vec3 = [0, 0, -1];
  const updateDown = (camera: SceneCamera) => {
    if (downCamera !== camera) {
      downCamera = camera;
      const up = sceneUp(options.frame, camera.eye);
      down = [-up[0], -up[1], -up[2]];
    }
  };
  // Shift the density adjustment from the raster to the cut gradually as
  // a ground pixel stretches from two to four times its nadir footprint.
  const grazingWeight = (view: SceneCamera) => {
    if (view.far !== undefined) return 0;
    updateDown(view);
    const cosine = dot(view.forward, down);
    return Math.max(0, Math.min(1, 2 - 4 * cosine));
  };
  const rasterTile = (
    mapLayer: number,
    mapTile: TileId,
    node: () => SurfaceNode,
    limited = false,
  ) => {
    if (!distanceFalloff || !camera) return mapTile;
    const input = rasterSources[mapLayer]!;
    // Preserve overview coverage and the tighter limit at capacity.
    const weight =
      !limited &&
      mapTile.z > REGIONAL_ZOOM &&
      input.kind !== "generated" &&
      input.maxZoom > dataLimit
        ? grazingWeight(camera)
        : 0;
    if (weight === 1) return mapTile;
    updateDown(camera);
    return imageryTileWithFalloff(
      camera,
      down,
      distanceFalloff * (1 - weight),
      input,
      mapTile,
      node().surfaceBounds,
      // Limit the focus boost near the horizon. At capacity, restore
      // full grazing-angle falloff to protect the foreground.
      limited ? 1 : Math.max(0.25, dot(camera.forward, down)),
    );
  };
  const rasterReplacementReady = (mapTile: TileId, node: () => SurfaceNode) =>
    overlays.every((overlayLayer, mapLayer) =>
      overlayLayer.settled(rasterTile(mapLayer, mapTile, node)),
    );

  const waitingOnImagery = (
    lookupKey: string,
    mapTile: TileId,
    node: () => SurfaceNode,
  ) => finerCoverage.has(lookupKey) && !rasterReplacementReady(mapTile, node);

  const fitDrawCut = (
    visible: readonly SurfaceDraw[],
    held: readonly SelectedNode[],
    areas: Map<string, OverlayRegion>,
    view: SceneCamera,
  ) => {
    if (!held.length && visible.length <= maximumPatches) return visible;
    type Replacement = {
      readonly key: string;
      readonly draw: SurfaceDraw;
      readonly descendants: Set<SurfaceDraw>;
      readonly hold?: SelectedNode;
    };
    const groups = new Map<string, Replacement>();
    const selected = new Set(visible);
    const drawnKeys = new Set(
      visible.map(({ tile: mapTile }) => tileKey(mapTile)),
    );
    const shownBranches = new Set<string>();
    for (const node of held) {
      const { tile: mapTile } = surfaceDescription(node.node);
      if (!drawnKeys.has(node.key)) {
        groups.set(node.key, {
          key: node.key,
          draw: drawFor(mapTile),
          descendants: new Set(),
          hold: node,
        });
      }
    }
    for (const draw of visible) {
      for (
        let mapTile = tileParent(draw.tile);
        mapTile;
        mapTile = tileParent(mapTile)
      ) {
        const key = tileKey(mapTile);
        shownBranches.add(key);
        let group = groups.get(key);
        if (!group) {
          if (drawnKeys.has(key)) continue;
          group = {
            key,
            draw: drawFor(mapTile),
            descendants: new Set(),
          };
          groups.set(key, group);
        }
        group.descendants.add(draw);
      }
    }
    const planes = cullingPlanes(view);
    const eye = sceneToEcef(options.frame, view.eye);
    const covered = (node: StreamNode): boolean => {
      if (drawnKeys.has(node.key)) return true;
      const { bounds: extent, patch: surfacePatch } = drawFor(
        surfaceDescription(node).tile,
      );
      const { occludee } = surfacePatch;
      if (
        !boxIntersectsPlanes(extent, planes) ||
        (occludee && isBelowHorizon(eye, occludee))
      )
        return true;
      return (
        shownBranches.has(node.key) && !!cut.childrenOf(node)?.every(covered)
      );
    };
    const includeAncestors = (draw: SurfaceDraw) => {
      for (
        let mapTile = tileParent(draw.tile);
        mapTile;
        mapTile = tileParent(mapTile)
      )
        groups.get(tileKey(mapTile))?.descendants.add(draw);
    };
    const replace = (
      group: Replacement,
      childTiles: readonly SurfaceDraw[],
    ) => {
      for (const draw of childTiles) selected.delete(draw);
      selected.add(group.draw);
      reuseImagery(areas, group.key, group.draw.tile);
      includeAncestors(group.draw);
    };
    // Fill exposed gaps without replacing retained detail.
    const fillStyle = (node: StreamNode): void => {
      if (covered(node)) return;
      const childNodes = shownBranches.has(node.key)
        ? cut.childrenOf(node)
        : undefined;
      if (childNodes) {
        for (const childNode of childNodes) fillStyle(childNode);
        return;
      }
      const { tile: mapTile } = surfaceDescription(node);
      const draw = drawFor(mapTile);
      selected.add(draw);
      reuseImagery(areas, node.key, mapTile);
      includeAncestors(draw);
    };
    for (const batch of groups.values())
      if (batch.hold) fillStyle(batch.hold.node);
    if (selected.size > maximumPatches) {
      const ordered = [...groups.values()]
        .filter((group) => group.descendants.size > 1)
        .map((group) => {
          const extent = group.draw.bounds;
          return {
            group,
            size: projectedErrorCssPx(
              view,
              Math.max(extent.halfExtents[0], extent.halfExtents[1]),
              distanceToBox(extent, view.eye),
            ),
          };
        })
        .sort(
          (a, b) =>
            Number(!!b.group.hold) - Number(!!a.group.hold) || a.size - b.size,
        );
      for (const { group } of ordered) {
        const childTiles = [...group.descendants].filter((draw) =>
          selected.has(draw),
        );
        if (childTiles.length < 2) continue;
        replace(group, childTiles);
        if (selected.size <= maximumPatches) break;
      }
    }
    if (
      selected.size === visible.length &&
      visible.every((draw) => selected.has(draw))
    )
      return visible;
    return [...selected];
  };

  let patchLimit = maximumPatches;
  const cut = createSurfaceCut({
    frame: options.frame,
    get maximumPatches() {
      return patchLimit;
    },
    maximumZoom,
    maximumDataZoom: dataLimit,
    geometryLevel: geometryLevelOf,
    maximumErrorCssPx: options.maximumErrorCssPx ?? 1,
    imageryScale(bounds) {
      if (!camera || !distanceFalloff) return 1;
      const weight = grazingWeight(camera);
      if (!weight) return 1;
      const { cosine } = groundRay(camera, down, bounds);
      // Preserve full density through the view axis and cap the reduction
      // at two levels for distant raster detail.
      const focus = 0.25;
      return cosine >= focus
        ? 1
        : Math.max(0.25, (cosine / focus) ** (weight * distanceFalloff));
    },
    imagery: () => rasterSources,
    describe: source
      ? (mapTile, envelope) =>
          source.describe(mapTile, envelope ?? envelopeOf(mapTile))
      : (mapTile) => {
          if (options.geometry?.height) {
            const {
              bounds: extent,
              surfaceBounds,
              occludee,
              errors: failures,
              geometricError,
            } = tessellatePatch(options.frame, mapTile, options.geometry);
            return {
              tile: mapTile,
              bounds: extent,
              surfaceBounds,
              occludee,
              errors: failures,
              geometricError,
            };
          }
          const detailTiles = describeFlatPatch(
            options.frame,
            mapTile,
            options.geometry?.segments ?? DEFAULT_SEGMENTS,
            options.geometry?.dataError ?? 0,
          );
          return {
            tile: mapTile,
            ...detailTiles,
            occludee: boxOccludee(
              options.frame,
              detailTiles.bounds,
              -detailTiles.errors.chordSag,
            ),
          };
        },
    contentState: (node) => {
      return waitingOnImagery(tileKey(node.tile), node.tile, () => node)
        ? "loading"
        : "ready";
    },
    heights: source ? envelopeOf : undefined,
  });

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDemand = () => {
    clearTimeout(refreshTimer);
    geometry.update(new Map());
    for (const overlayLayer of overlays) overlayLayer.clear();
  };

  const resetCameraHistory = () => {
    awaitingReplacement = false;
    previousView = undefined;
    refineAt = 0;
    zooming = false;
    invalidate();
  };

  return {
    engine: cut.engine,
    resetCameraHistory,
    setSceneCamera(next) {
      camera = next;
    },
    setRasterSource(index, next) {
      if (disposed) return;
      const layer = overlays[index];
      const previous = rasterSources[index];
      if (!layer || !previous)
        throw new RangeError("Unknown raster layer " + index);
      if (previous === next) return;
      if (previous.kind === "generated")
        throw new RangeError("Cannot replace generated imagery");
      if (next.tileSize !== previous.tileSize)
        throw new RangeError(
          "Raster sources in a layer must have the same tile size",
        );
      layer.replace(rasterLayer(next));
      delete lastCompleteRegions[index];
      rasterSources[index] = next;
      resetCameraHistory();
    },
    setActive(next) {
      active = next;
      if (!next) {
        clearDemand();
        selection = empty;
      }
      invalidate();
    },
    prepareFrame() {
      if (!active || disposed || !camera || preparedFrame === resources.frame)
        return;
      preparedFrame = resources.frame;
      const limit = Math.min(
        maximumPatches,
        context.patchLimit?.() ?? Infinity,
      );
      if (patchLimit !== limit) {
        patchLimit = limit;
        cut.engine.invalidate();
      }
      nextFills = new Map();
      groundByAncestor.clear();
      skirtByTile.clear();
      const lastView = previousView;
      // Above one zoom level per second, favor coverage over detail that
      // may already be out of view when its transfer completes.
      const elapsed = resources.timestamp - lastScaleTime;
      if (camera !== lastView) {
        if (
          camera.far === undefined &&
          camera.focusDistance &&
          lastView?.focusDistance &&
          elapsed > 0 &&
          Math.abs(Math.log2(camera.focusDistance / lastView.focusDistance)) >
            elapsed / 1000
        )
          refineAt = resources.timestamp + 100;
        lastScaleTime = resources.timestamp;
      }
      // Revisit the same cut after the last wheel event even if no tile arrives.
      const fastZoom = resources.timestamp < refineAt;
      if (fastZoom) resources.invalidate();
      if (fastZoom !== zooming) changed = true;
      zooming = fastZoom;
      // Keep forecast requests active while the camera rests between
      // wheel events. Intermediate uploads also trigger selection passes.
      if (camera !== lastView) pullbackFrom = lastView;
      previousView = camera;
      finerCoverage.clear();
      // A pan or turn can coarsen part of the visible ground without
      // changing the camera scale. Hold only overlapping descendants.
      if (overlays.length && lastView && lastView !== camera)
        awaitingReplacement = true;
      if (awaitingReplacement) {
        const eye = sceneToEcef(options.frame, camera.eye);
        const planes = cullingPlanes(camera);
        for (const {
          tile: mapTile,
          patch: surfacePatch,
          bounds: extent,
        } of selection.drawn) {
          if (
            !boxIntersectsPlanes(extent, planes) ||
            (surfacePatch.occludee &&
              isBelowHorizon(eye, surfacePatch.occludee))
          )
            continue;
          for (
            let parent = tileParent(mapTile);
            parent;
            parent = tileParent(parent)
          ) {
            const key = tileKey(parent);
            if (finerCoverage.has(key)) break;
            finerCoverage.add(key);
          }
        }
      }
      usedFallbackKeys.clear();
      previousValue = priorHeight(options.frame, camera);
      const updated = cut.update(camera, resources.frame);
      if (cut.descriptionPending()) resources.invalidate();
      const engine = cut.engine;
      const areas = new Map<string, OverlayRegion>();
      const visible: SurfaceDraw[] = [];
      const held: SelectedNode[] = [];
      const leafTiles: SelectedNode[] = [];
      const chainTiles = new Map<string, TileId>();
      // Keep unchanged grids resident.
      const keepOnly = !changed && !updated;
      newDraws = new Map();
      for (let i = 0; i < engine.used.size; i += 1) {
        const state = engine.used.get(i);
        const { tile } = surfaceDescription(state.node);
        geometry.use(geometryKey(tile));
        if (keepOnly) continue;
        // Only stable leaves request fresh imagery.
        if (state.leaf && state.inFrustum) {
          const blocked = waitingOnImagery(state.key, tile, () =>
            cut.bounds(state.node),
          );
          areas.set(state.key, {
            blocked,
            weight: imageryWeight(
              camera,
              cut.bounds(state.node).surfaceBounds,
              state.centerOffset,
            ),
            tile,
            request: !state.expanding && !state.cached,
          });
          if (blocked) held.push(state);
        }
        if (state.cached || state.history) continue;
        if (state.leaf) leafTiles.push(state);
        else if (state.inFrustum && isChainLevel(tile.z, dataLimit))
          chainTiles.set(tileKey(tile), tile);
      }
      for (let i = 0; !keepOnly && i < engine.displayed.size; i += 1) {
        const entry = engine.displayed.get(i);
        const { tile: mapTile } = surfaceDescription(entry.node);
        if (!entry.inFrustum) continue;
        visible.push(drawFor(mapTile));
        reuseImagery(areas, entry.key, mapTile);
      }
      for (const [i, overlayLayer] of overlays.entries())
        overlayLayer.retain(selection.rasterLayers[i] ?? []);
      if (cut.descriptionPending()) resources.invalidate();
      if (keepOnly) return;
      changed = false;
      // Parent bounds and geometry must arrive before dependent leaves.
      const desired = new Map<string, TileDemand>([
        [tileKey(root), { depth: 0, priority: chainPriority(0) }],
      ]);
      for (const [key, tile] of chainTiles)
        desired.set(key, { depth: tile.z, priority: chainPriority(tile.z) });
      for (const [itemIndex, item] of leafTiles
        .sort(compareWantedCoarseFirst)
        .entries()) {
        const base = geometryTile(surfaceDescription(item.node).tile);
        const cacheKey = tileKey(base);
        if (!desired.has(cacheKey))
          desired.set(cacheKey, {
            depth: base.z,
            priority: selectionRequestRank(itemIndex),
          });
      }
      // Keep the fallback chain, resident grids and in-flight refinement.
      if (zooming && source && fallbackZoom > 0) {
        for (const [key, { depth }] of desired)
          if (depth > fallbackZoom && geometry.state(key) === "unloaded")
            desired.delete(key);
      }
      // While bounds are stale, keep outstanding requests from the last
      // complete selection.
      const complete = !cut.descriptionPending();
      if (complete) lastCompleteDemand = desired;
      const demand = new Map(lastCompleteDemand);
      const refreshed = new Map<string, LoadStage<SurfacePatch>>();
      if (source?.refresh) {
        for (let i = 0; i < engine.used.size; i += 1) {
          const entry = engine.used.get(i);
          if (!entry.inFrustum) continue;
          const patch = geometry.get(entry.key);
          if (!patch) continue;
          const stage = source.refresh(patch, preparation, lookup);
          if (!stage) continue;
          refreshed.set(entry.key, stage);
          demand.set(entry.key, { depth: entry.depth, priority: 1 });
        }
      }
      if (source?.refreshAt) {
        // Keep the current patch drawn during a replacement. Only wake an
        // idle scene for data that the current view still needs.
        clearTimeout(refreshTimer);
        const now = performance.now();
        let next = Infinity;
        for (const key of demand.keys()) {
          const patch = geometry.get(key);
          if (!patch) continue;
          const due = source.refreshAt(patch);
          if (due === undefined) continue;
          if (due <= now)
            refreshed.set(key, source.request(patch.tile, preparation, lookup));
          else next = Math.min(next, due);
        }
        if (Number.isFinite(next))
          refreshTimer = setTimeout(
            invalidate,
            Math.min(next - now, 2_147_483_647),
          );
      }
      if (complete && updated)
        for (const lookupKey of provisionalPatches.keys())
          if (!usedFallbackKeys.has(lookupKey))
            provisionalPatches.delete(lookupKey);
      geometry.update(demand, refreshed);
      const fitted = fitDrawCut(visible, held, areas, camera);
      drawList = newDraws;
      fills = nextFills;
      const mapLayers = overlays.map((overlayLayer, mapLayer) => {
        const inputSource = rasterSources[mapLayer]!;
        const prior = lastCompleteRegions[mapLayer];
        const drape = (limited: boolean) => {
          const draped = [...areas].map(
            ([
              key,
              { tile: mapTile, request: pendingRequest, weight, blocked },
            ]) => {
              // An unfinished terrain traversal cannot choose a new imagery
              // budget. Reuse the last target even if finer images are cached.
              const target = !complete && prior?.targets.get(key);
              const node = distanceFalloff && engine.selected(key)?.node;
              return {
                patch: mapTile,
                weight,
                blocked,
                tile: target
                  ? target.tile
                  : node
                    ? rasterTile(
                        mapLayer,
                        mapTile,
                        () => cut.bounds(node),
                        limited,
                      )
                    : mapTile,
                request: pendingRequest && complete,
              };
            },
          );
          if (inputSource.kind === "generated" && camera)
            drapedWidths[mapLayer] = measureTileWidths(
              camera,
              inputSource,
              draped,
            );
          if (!complete)
            return partialRegions(draped, prior?.targets, inputSource.maxZoom);
          // Cache-only patches keep drawn detail visible while their
          // replacement is loading. Replay them alongside the requests.
          const targets = new Map<string, OverlayRegion>();
          for (const region of draped)
            targets.set(tileKey(region.patch), region);
          lastCompleteRegions[mapLayer] = { limited, targets };
          return draped;
        };
        return overlayLayer.update(
          drape(!complete && !!prior?.limited),
          held.length > 0,
          camera && !resources.saturated()
            ? pullbackTile(options.frame, camera, pullbackFrom, inputSource)
            : undefined,
          distanceFalloff && complete ? () => drape(true) : undefined,
          zooming,
        );
      });
      // Falloff may request more bounds after selection.
      if (cut.descriptionPending()) resources.invalidate();
      if (!held.length && complete) awaitingReplacement = false;
      if (
        fitted !== visible &&
        (fitted.length !== selection.drawn.length ||
          fitted.some((draw, itemIndex) => draw !== selection.drawn[itemIndex]))
      ) {
        cut.engine.invalidate();
        resources.invalidate();
      }
      selection = {
        drawn: fitted,
        visited: engine.stats.lastNodesVisited,
        rasterLayers: mapLayers,
        rasterPending: overlays.some(
          (overlayLayer) => overlayLayer.pending > 0,
        ),
      };
    },
    residentReferenceHeight,
    drawSet: () => selection,
    workInputs() {
      const operations =
        geometry.pending +
        overlays.reduce(
          (total, overlayLayer) => total + overlayLayer.pending,
          0,
        );
      return {
        work: {
          operations: operations + Number(cut.descriptionPending() || zooming),
          progressSerial: progress,
        },
        physicalTileOperations: operations,
        physicalHierarchyOperations: 0,
      };
    },
    beginInteraction() {},
    endInteraction() {},
    dispose() {
      disposed = true;
      clearTimeout(refreshTimer);
      stopPressure();
      geometry.dispose();
      preparation.dispose();
      for (const overlayLayer of overlays) overlayLayer.dispose();
      selection = empty;
    },
  };
};

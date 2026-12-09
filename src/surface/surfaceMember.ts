import { TileAttemptsExhausted } from "../core/retryPolicy";
import { boxOccludee, isBelowHorizon } from "../core/horizon";
import { boxIntersectsPlanes, distanceToBox } from "../core/orientedBox";
import {
  rasterTileUrl,
  type RasterImage,
  type RasterSource,
} from "./rasterImagery";
import {
  cullingPlanes,
  projectedErrorCssPx,
  type SceneCamera,
} from "../core/sceneCamera";
import { sceneToEcef, type SceneFrame } from "../core/sceneFrame";
import type { LoadStage } from "../core/stream/loadStages";
import { leavesViewportBeforeLoad } from "../core/stream/requestVisibility";
import {
  mayRequestUnderCacheLimit,
  selectionRequestRank,
} from "../core/stream/requestPriority";
import type { ResourcePipeline } from "../core/stream/resourcePipeline";
import {
  compareWantedCoarseFirst,
  type SelectedNode,
  type SelectionEngine,
  type StreamNode,
} from "../core/stream/selectionEngine";
import { createTileData, type TileDemand } from "../core/stream/tileData";
import type { SceneStreamedMember } from "../core/streamedMember";
import {
  createSurfaceCut,
  rasterCovers,
  surfaceDescription,
  type SurfaceNode,
  type HeightEnvelope,
} from "./surfaceCut";
import {
  DEFAULT_SEGMENTS,
  describeFlatPatch,
  samplePatchHeights,
  patchReferenceHeight,
  tessellatePatch,
  exaggerateHeight,
  type PatchOptions,
  type SurfacePatch,
} from "./surfacePatch";
import {
  createSurfacePreparation,
  type SurfacePreparation,
} from "./surfacePreparation";
import { readTileTransport, TileResponseError } from "../core/tileResponse";
import {
  latitudeToMercatorY,
  tileKey,
  tileParent,
  type TileId,
} from "../core/webMercator";

type SurfacePatchLookup = (tile: TileId) => SurfacePatch | undefined;

export type SurfaceGeometrySource = {
  readonly maxZoom?: number;
  describe(tile: TileId, envelope?: HeightEnvelope): SurfaceNode;
  upsample?(
    tile: TileId,
    ancestor: SurfacePatch,
    preparation: SurfacePreparation,
    signal: AbortSignal,
  ): Promise<SurfacePatch>;
  request(
    tile: TileId,
    preparation: SurfacePreparation,
    lookup?: SurfacePatchLookup,
  ): LoadStage<SurfacePatch>;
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
  readonly rasterLayers?: readonly RasterSource[];
  readonly maximumErrorCssPx?: number;
  readonly maximumPatches?: number;
  readonly maximumZoom?: number;
  readonly maximumDataZoom?: number;
  readonly onError?: (error: unknown) => void;
};

export type SurfaceDrawSet = {
  readonly drawn: readonly SurfacePatch[];
  readonly visited: number;
  readonly rasterLayers: readonly (readonly RasterImage[])[];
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
const parseTileKey = (id: string): TileId => {
  const [z, x, y] = id.split("/").map(Number);
  return { z: z!, x: x!, y: y! };
};
const keyAtZoom = (tile: TileId, maximum: number): TileId => {
  const z = Math.min(tile.z, maximum);
  const divisor = 2 ** (tile.z - z);
  return {
    z,
    x: Math.floor(tile.x / divisor),
    y: Math.floor(tile.y / divisor),
  };
};
const patchBytes = (patch: SurfacePatch) =>
  patch.offsets.byteLength +
  patch.uvs.byteLength +
  patch.scenePositions.byteLength +
  patch.heights.byteLength +
  (patch.validHeights?.byteLength ?? 0) +
  (patch.renderedPositions?.byteLength ?? 0);

export const createSurfaceMember = (
  context: {
    readonly resources: ResourcePipeline;
    readonly scheduleRender: () => void;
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
  const maxData =
    options.maximumDataZoom ?? source?.maxZoom ?? options.maximumZoom ?? 22;
  const rasterSources = [...(options.rasterLayers ?? [])];
  let camera: SceneCamera | undefined;
  let active = true;
  let disposed = false;
  let changed = true;
  let progress = 0;
  let preparedFrame = 0;
  let previousView: SceneCamera | undefined;
  let previousTime = 0;
  let deferred = false;
  let selection = empty;

  const invalidate = () => {
    progress += 1;
    changed = true;
    cut.engine.invalidate();
    context.scheduleRender();
  };

  const lookup: SurfacePatchLookup = (tile) => geometry.get(tileKey(tile));
  const geometry = createTileData<SurfacePatch>({
    resources,
    member: options.member,
    onError: reportNetworkFailure,
    change: invalidate,
    byteLength: (patch) =>
      patchBytes(patch) + (source?.extraBytes?.(patch) ?? 0),
    stage(key): LoadStage<SurfacePatch> {
      const tile = parseTileKey(key);
      if (source && tile.z <= maxData)
        return source.request(tile, preparation, lookup);
      return {
        lane: "decode",
        async run(signal) {
          if (source?.upsample) {
            const ancestor = geometry.get(tileKey(keyAtZoom(tile, maxData)));
            if (!ancestor) throw new Error("Elevation ancestor is unavailable");
            return {
              value: await source.upsample(tile, ancestor, preparation, signal),
            };
          }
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
  const fallbackInputs = new Map<
    string,
    { tile: TileId; base: SurfacePatch }
  >();
  const wantedFallback = new Map<string, string>();
  const previousFallback = new Map<string, string>();
  const fallback = createTileData({
    resources,
    member: options.member,
    change: invalidate,
    byteLength: patchBytes,
    stage(key): LoadStage<SurfacePatch> {
      const { tile, base } = fallbackInputs.get(key)!;
      return {
        lane: "decode",
        async run(signal) {
          return {
            value: await source!.upsample!(tile, base, preparation, signal),
          };
        },
      };
    },
  });
  const readyPatch = (key: string) => {
    const exact = geometry.get(key);
    if (exact) return exact;
    const next = wantedFallback.get(key);
    const derived = next && fallback.get(next);
    if (derived) {
      previousFallback.set(key, next);
      return derived;
    }
    const previous = previousFallback.get(key);
    if (previous) return fallback.get(previous);
  };
  const markUsed = (key: string) => {
    geometry.use(key);
    const current = wantedFallback.get(key);
    const previous = previousFallback.get(key);
    if (current) fallback.use(current);
    if (previous) fallback.use(previous);
  };
  const createOverlay = (source: RasterSource) =>
    createTileData({
      resources,
      member: options.member,
      onError: reportNetworkFailure,
      change: invalidate,
      byteLength: (image: RasterImage) => image.pixels.byteLength,
      stage(key): LoadStage<RasterImage> {
        const tile = parseTileKey(key);
        const url = rasterTileUrl(source, tile);
        return {
          lane: "network",
          url,
          async run(signal) {
            const response = await readTileTransport(url, () =>
              fetch(url, { signal }),
            );
            if (!response.ok)
              throw new TileResponseError("Imagery " + key, response.status);
            const blob = await readTileTransport(url, () => response.blob());
            return {
              next: {
                lane: "decode",
                async run(signal) {
                  const value = await preparation.raster(
                    {
                      blob,
                      tile,
                      size: source.tileSize,
                      noDataRgb: source.noDataRgb,
                    },
                    signal,
                  );
                  return {
                    value: { ...value, attribution: source.attribution },
                  };
                },
              },
            };
          },
        };
      },
    });
  const stopPressure = resources.onCachePressure(invalidate);
  const overlays = rasterSources.map((source) => ({
    current: createOverlay(source),
    previous: [] as RasterImage[],
  }));

  const envelopes = new WeakMap<SurfacePatch, HeightEnvelope | null>();
  const elevationEnvelope = (key: string) => {
    const patch = geometry.get(key);
    if (!patch || patch.elevationAncestor) return;
    if (!envelopes.has(patch)) {
      let min = Infinity;
      let max = -Infinity;
      for (let i = 0; i < patch.heights.length; i += 1) {
        if (patch.validHeights?.[i] === 0) continue;
        const value = exaggerateHeight(patch.heights[i]!, patch.exaggeration);
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
      envelopes.set(
        patch,
        min <= max ? [min - patch.errors.data, max + patch.errors.data] : null,
      );
    }
    return envelopes.get(patch) ?? undefined;
  };
  const finerCoverage = new Set<string>();
  let awaitingWiderImagery = false;
  const viewScale = (view: SceneCamera) =>
    (view.far === undefined ? (view.focusDistance ?? view.near) : 1) /
    view.projection.fy;
  const rasterReplacementReady = (tile: TileId) =>
    rasterSources.every((source, index) => {
      const raster = keyAtZoom(tile, source.maxZoom);
      if (!rasterCovers(source, tile) || raster.z < (source.minZoom ?? 0))
        return true;
      const state = overlays[index]!.current.state(tileKey(raster));
      return state === "ready" || state === "failed";
    });

  const holdsForImagery = (tile: TileId, key: string) =>
    finerCoverage.has(key) && !rasterReplacementReady(tile);

  const fitDrawCut = (
    drawn: readonly SurfacePatch[],
    held: readonly SelectedNode[],
    regions: Map<string, TileId>,
    view: SceneCamera,
  ) => {
    if (!held.length && drawn.length <= maximumPatches) return drawn;
    type Replacement = {
      readonly key: string;
      readonly patch: SurfacePatch;
      readonly descendants: Set<SurfacePatch>;
      readonly hold?: SelectedNode;
    };
    const groups = new Map<string, Replacement>();
    const selected = new Set(drawn);
    const drawnKeys = new Set(drawn.map((patch) => tileKey(patch.tile)));
    const shownBranches = new Set<string>();
    for (const node of held) {
      const patch = readyPatch(node.key);
      if (patch && !drawnKeys.has(node.key)) {
        groups.set(node.key, {
          key: node.key,
          patch,
          descendants: new Set(),
          hold: node,
        });
      }
    }
    for (const patch of drawn) {
      for (let tile = tileParent(patch.tile); tile; tile = tileParent(tile)) {
        const key = tileKey(tile);
        shownBranches.add(key);
        let group = groups.get(key);
        if (!group) {
          if (drawnKeys.has(key)) continue;
          const ancestor = readyPatch(key);
          if (!ancestor) continue;
          group = { key, patch: ancestor, descendants: new Set() };
          groups.set(key, group);
        }
        group.descendants.add(patch);
      }
    }
    const planes = cullingPlanes(view);
    const eye = sceneToEcef(options.frame, view.eye);
    const covered = (node: StreamNode): boolean => {
      if (drawnKeys.has(node.key)) return true;
      const { bounds, occludee } =
        readyPatch(node.key) ?? surfaceDescription(node);
      if (
        !boxIntersectsPlanes(bounds, planes) ||
        (occludee && isBelowHorizon(eye, occludee))
      )
        return true;
      return (
        shownBranches.has(node.key) && !!cut.childrenOf(node)?.every(covered)
      );
    };
    const replace = (
      group: Replacement,
      descendants: readonly SurfacePatch[],
    ) => {
      for (const patch of descendants) selected.delete(patch);
      selected.add(group.patch);
      regions.set(group.key, group.patch.tile);
      markUsed(group.key);
      for (
        let tile = tileParent(group.patch.tile);
        tile;
        tile = tileParent(tile)
      )
        groups.get(tileKey(tile))?.descendants.add(group.patch);
    };
    // A wider frame can reveal a sibling outside the previous cut. Keep the
    // ready ancestor in that case so retaining detail cannot expose a hole.
    for (const group of groups.values()) {
      if (group.hold && !covered(group.hold.node)) {
        replace(group, [...group.descendants]);
        groups.delete(group.key);
      }
    }
    if (selected.size > maximumPatches) {
      const ordered = [...groups.values()]
        .filter((group) => group.descendants.size > 1)
        .map((group) => {
          const bounds = group.patch.surfaceBounds;
          return {
            group,
            size: projectedErrorCssPx(
              view,
              Math.max(...bounds.halfExtents),
              distanceToBox(bounds, view.eye),
            ),
          };
        })
        .sort(
          (a, b) =>
            Number(!!b.group.hold) - Number(!!a.group.hold) || a.size - b.size,
        );
      for (const { group } of ordered) {
        const descendants = [...group.descendants].filter((patch) =>
          selected.has(patch),
        );
        if (descendants.length < 2) continue;
        replace(group, descendants);
        if (selected.size <= maximumPatches) break;
      }
    }
    if (
      selected.size === drawn.length &&
      drawn.every((patch) => selected.has(patch))
    )
      return drawn;
    return [...selected];
  };

  const cut = createSurfaceCut({
    frame: options.frame,
    maximumPatches,
    maximumZoom: options.maximumZoom ?? 22,
    maximumDataZoom: maxData,
    maximumErrorCssPx: options.maximumErrorCssPx ?? 1,
    imagery: () => rasterSources,
    describe:
      source?.describe ??
      ((tile) => {
        if (options.geometry?.height) {
          // Selection bounds must describe the sampled ground, including its displacement from the ellipsoid.
          const { bounds, surfaceBounds, occludee, errors, geometricError } =
            tessellatePatch(options.frame, tile, options.geometry);
          return {
            tile,
            bounds,
            surfaceBounds,
            occludee,
            errors,
            geometricError,
          };
        }
        const details = describeFlatPatch(
          options.frame,
          tile,
          options.geometry?.segments ?? DEFAULT_SEGMENTS,
          options.geometry?.dataError ?? 0,
        );
        return {
          tile,
          ...details,
          occludee: boxOccludee(
            options.frame,
            details.bounds,
            -details.errors.chordSag,
          ),
        };
      }),
    contentState: ({ tile }) => {
      const key = tileKey(tile);
      if (!readyPatch(key)) return geometry.state(key);
      return holdsForImagery(tile, key) ? "loading" : "ready";
    },
    heights: source ? elevationEnvelope : undefined,
  });

  const updateOverlay = (index: number, patches: readonly TileId[]) => {
    const source = rasterSources[index]!;
    const overlay = overlays[index]!;
    const minimumZoom = source.minZoom ?? 0;
    const regions = patches
      .filter((patch) => rasterCovers(source, patch))
      .map((patch) => keyAtZoom(patch, source.maxZoom));
    const coverage = new Map<string, TileId>();
    for (const tile of regions) {
      for (
        let level: TileId | undefined = tile;
        level && level.z >= minimumZoom;
        level = tileParent(level)
      ) {
        const key = tileKey(level);
        if (coverage.has(key)) break;
        coverage.set(key, level);
      }
    }
    // Reserve coverage before loading details so the admitted cut is a
    // function of the view and limit, independent of response arrival.
    const admitted =
      awaitingWiderImagery || coverage.size <= source.maximumTiles
        ? coverage
        : new Map(
            [...coverage]
              .sort(([, a], [, b]) => a.z - b.z || a.y - b.y || a.x - b.x)
              .slice(0, source.maximumTiles),
          );
    const wants = new Map<string, TileDemand>();
    const detailWants = new Map<string, TileDemand>();
    const contributing = new Map<string, RasterImage>();
    for (const region of regions) {
      let tile: TileId | undefined = region;
      while (tile && tile.z >= minimumZoom && !admitted.has(tileKey(tile)))
        tile = tileParent(tile);
      if (!tile || tile.z < minimumZoom) continue;
      let nearest: TileId | undefined;
      let hasIntermediate = false;
      for (
        let level: TileId | undefined = tile;
        level && level.z >= minimumZoom;
        level = tileParent(level)
      ) {
        const key = tileKey(level);
        const image = overlay.current.get(key);
        if (image) {
          contributing.set(key, image);
          overlay.current.use(key);
          hasIntermediate ||= level.z > 2;
        } else if (
          !hasIntermediate &&
          overlay.current.state(key) !== "failed"
        ) {
          nearest = level;
        }
      }
      if (nearest && nearest.z !== tile.z) {
        const key = tileKey(tile);
        const state = overlay.current.state(key);
        if (state !== "ready" && state !== "failed")
          detailWants.set(key, { depth: tile.z, priority: 1 / (2 + tile.z) });
      }
      if (nearest)
        wants.set(tileKey(nearest), {
          depth: nearest.z,
          priority: 1 / (2 + nearest.z),
        });
    }
    // Keep enough raster slots for covering ancestors before racing a finer
    // response against a slower overview.
    if (coverage.size <= source.maximumTiles)
      for (const [key, demand] of detailWants) wants.set(key, demand);
    overlay.current.update(wants);
    if (awaitingWiderImagery) {
      for (const image of overlay.current.values()) {
        if (image.tile.z > 2) continue;
        const key = tileKey(image.tile);
        overlay.current.use(key);
        contributing.set(key, image);
      }
    }
    const available = [...contributing.values()];
    if (available.length) overlay.previous = [];
    return available.length ? available : overlay.previous;
  };

  const clearDemand = () => {
    geometry.update(new Map());
    fallback.update(new Map());
    for (const { current } of overlays) current.update(new Map());
  };

  const resetCameraHistory = () => {
    awaitingWiderImagery = false;
    previousView = undefined;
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
      if (next.tileSize !== previous.tileSize)
        throw new RangeError(
          "Raster sources in a layer must have the same tile size",
        );
      layer.previous = [...layer.current.values()];
      layer.current.dispose();
      layer.current = createOverlay(next);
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
      const lastView = previousView;
      const elapsed = resources.timestamp - previousTime;
      previousView = camera;
      previousTime = resources.timestamp;
      finerCoverage.clear();
      if (
        overlays.length &&
        lastView &&
        lastView !== camera &&
        viewScale(camera) > viewScale(lastView)
      ) {
        awaitingWiderImagery = true;
      }
      if (awaitingWiderImagery) {
        const eye = sceneToEcef(options.frame, camera.eye);
        const planes = cullingPlanes(camera);
        for (const patch of selection.drawn) {
          if (
            !boxIntersectsPlanes(patch.bounds, planes) ||
            (patch.occludee && isBelowHorizon(eye, patch.occludee))
          )
            continue;
          for (
            let parent = tileParent(patch.tile);
            parent;
            parent = tileParent(parent)
          )
            finerCoverage.add(tileKey(parent));
        }
      }
      const updated = cut.update(camera, resources.frame);
      if (cut.descriptionPending()) resources.invalidate();
      const engine = cut.engine;
      const wanted = new Map<string, TileDemand>();
      const needed = new Map<string, SelectedNode>();
      const temporary = new Map<string, TileDemand>();
      const regions = new Map<string, TileId>();
      const drawn: SurfacePatch[] = [];
      const held: SelectedNode[] = [];
      for (let i = 0; i < engine.used.size; i += 1) {
        const state = engine.used.get(i);
        const { tile } = surfaceDescription(state.node);
        markUsed(state.key);
        if (state.leaf) {
          if (state.inFrustum) {
            regions.set(state.key, tile);
            if (holdsForImagery(tile, state.key) && readyPatch(state.key))
              held.push(state);
          }
          if (!geometry.get(state.key)) needed.set(state.key, state);
          else {
            wantedFallback.delete(state.key);
            previousFallback.delete(state.key);
          }
        }
      }
      for (let i = 0; i < engine.displayed.size; i += 1) {
        const entry = engine.displayed.get(i);
        const patch = readyPatch(entry.key);
        if (patch && entry.inFrustum) {
          drawn.push(patch);
          regions.set(entry.key, patch.tile);
        }
      }
      for (const [i, layer] of overlays.entries()) {
        for (const image of layer.current.values())
          if (image.tile.z <= 2) layer.current.use(tileKey(image.tile));
        for (const { tile } of selection.rasterLayers[i] ?? [])
          layer.current.use(tileKey(tile));
      }
      if (!changed && !updated && !deferred) return;
      changed = false;
      deferred = false;
      for (let i = 0; i < engine.wanted.size; i += 1) {
        const entry = engine.wanted.get(i);
        needed.set(entry.key, entry);
      }
      fallbackInputs.clear();
      const ordered = [...needed.values()].sort(compareWantedCoarseFirst);
      for (const [index, entry] of ordered.entries()) {
        if (!mayRequestUnderCacheLimit(entry, resources.saturated())) continue;
        const { tile, surfaceBounds } = surfaceDescription(entry.node);
        if (
          entry.leaf &&
          entry.belowDisplayed > 1 &&
          lastView &&
          lastView !== camera &&
          leavesViewportBeforeLoad(
            lastView,
            camera,
            surfaceBounds.center,
            Math.hypot(...surfaceBounds.halfExtents),
            elapsed,
            resources.requests.networkMs(),
          )
        ) {
          deferred = true;
          continue;
        }
        const rank = selectionRequestRank(index);
        if (source?.upsample && entry.leaf) {
          for (let parent = entry.parent; parent; parent = parent.parent) {
            const base = geometry.get(parent.key);
            if (!base) continue;
            const key = entry.key + "@" + parent.depth;
            wantedFallback.set(entry.key, key);
            fallbackInputs.set(key, { tile, base });
            temporary.set(key, { depth: tile.z, priority: rank * 0.5 });
            geometry.use(parent.key);
            break;
          }
        }
        if (source?.upsample && tile.z > maxData) {
          const base = tileKey(keyAtZoom(tile, maxData));
          if (!geometry.get(base)) {
            if (!wanted.has(base))
              wanted.set(base, { depth: maxData, priority: rank });
            continue;
          }
          geometry.use(base);
        }
        wanted.set(entry.key, { depth: tile.z, priority: rank });
      }
      if (!geometry.get(tileKey(root)) && regions.size)
        wanted.set(tileKey(root), { depth: 0, priority: 2 });
      // Retain a prepared ancestor surface while exact elevation is unavailable.
      fallback.update(temporary);
      for (const key of wantedFallback.keys()) {
        if (engine.isUsed(key)) continue;
        wantedFallback.delete(key);
        previousFallback.delete(key);
      }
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
          wanted.set(entry.key, { depth: entry.depth, priority: 1 });
        }
      }
      geometry.update(wanted, refreshed);
      if (deferred) resources.invalidate();
      const fitted = fitDrawCut(drawn, held, regions, camera);
      const layers = overlays.map((_, index) =>
        updateOverlay(index, [...regions.values()]),
      );
      if (awaitingWiderImagery && !held.length) {
        awaitingWiderImagery = false;
        // Reapply the stationary raster budget to the completed transition.
        invalidate();
      }
      if (
        fitted !== drawn &&
        (fitted.length !== selection.drawn.length ||
          fitted.some((patch, index) => patch !== selection.drawn[index]))
      ) {
        cut.engine.invalidate();
        resources.invalidate();
      }
      selection = {
        drawn: fitted,
        visited: engine.stats.lastNodesVisited,
        rasterLayers: layers,
        rasterPending: overlays.some(({ current }) => current.pending > 0),
      };
    },
    residentReferenceHeight(longitude, latitude) {
      const x = (longitude + Math.PI) / (2 * Math.PI);
      const y = Math.max(0, Math.min(1, latitudeToMercatorY(latitude)));
      const maximum = options.maximumZoom ?? 22;
      for (let zoom = maximum; zoom >= 0; zoom -= 1) {
        const count = 2 ** zoom;
        const patch = lookup({
          z: zoom,
          x: Math.min(count - 1, Math.floor(x * count)),
          y: Math.min(count - 1, Math.floor(y * count)),
        });
        if (!patch) continue;
        const height = patchReferenceHeight(patch, x, y);
        if (height !== undefined) return { height, zoom };
      }
    },
    drawSet: () => selection,
    workInputs() {
      const operations =
        geometry.pending +
        fallback.pending +
        overlays.reduce((sum, { current }) => sum + current.pending, 0);
      return {
        residentBytes: 0,
        work: {
          operations: operations + Number(cut.descriptionPending()),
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
      stopPressure();
      geometry.dispose();
      fallback.dispose();
      preparation.dispose();
      for (const { current } of overlays) current.dispose();
      selection = empty;
    },
  };
};

import { indexCoverageDescendants } from "./coverage";
import { isBelowHorizon } from "./horizon";
import { createLruCache } from "./lru";
import { boxIntersectsPlanes, distanceToBox } from "./orientedBox";
import {
  createRasterImagery,
  type RasterImage,
  type RasterSource,
  type RasterSurface,
} from "./rasterImagery";
import type { RequestStage } from "./requestAdmission";
import {
  cullingPlanes,
  projectedErrorCssPx,
  type SceneCamera,
} from "./sceneCamera";
import { sceneToEcef, type SceneFrame } from "./sceneFrame";
import {
  CULLED,
  importanceFromRootSseCssPx,
  type SceneStreamedMember,
  type SceneStreamedMemberContext,
} from "./streamedMember";
import {
  tessellatePatch,
  type PatchOptions,
  type SurfacePatch,
} from "./surfacePatch";
import {
  selectSurfacePatches,
  type SurfaceNode,
  type SurfaceSelection,
  type SurfaceSelectionOptions,
} from "./surfaceSelection";
import {
  tileAncestorKeys,
  tileChildren,
  tileKey,
  tileParent,
  type TileId,
} from "./webMercator";

export type SurfaceGeometrySource = {
  /** A conservative description available synchronously for traversal. */
  describe(tile: TileId): SurfaceNode;
  /** Return the first stage for this tile, such as network followed by compute. */
  request(tile: TileId): RequestStage<SurfacePatch>;
  /** Retry a transient source failure once while the tile is needed. */
  shouldRetry?(error: unknown): boolean;
};

export type SurfaceMemberOptions = Omit<
  SurfaceSelectionOptions,
  "patch" | "refine"
> & {
  readonly frame: SceneFrame;
  readonly geometry?: PatchOptions;
  readonly source?: SurfaceGeometrySource;
  readonly rasterLayers?: readonly RasterSource[];
  readonly cacheBytes?: number;
  /** Subdivide when the selected raster tiles need smaller sampling cells. */
  readonly refineForImagery?: boolean;
  /** Geometry already submitted by the renderer, for covering a widening view. */
  readonly presentedPatches?: () => readonly SurfacePatch[];
  /** Renderer demand for the layer's current page layout. */
  readonly rendererBytes: number;
};

const EMPTY: SurfaceDrawSet = {
  drawn: [],
  visited: 0,
  frustumCulled: 0,
  horizonCulled: 0,
};

const ROOT = { z: 0, x: 0, y: 0 } as const;
const rootKey = tileKey(ROOT);

/** Keep overlapping terrain and fill only the newly exposed regions. */
const fallbackCoverage = (
  previous: readonly SurfacePatch[],
  desired: readonly SurfaceNode[],
  descendants: ReadonlyMap<string, readonly SurfacePatch[]>,
  limit: number,
  available: (key: string) => SurfacePatch | undefined,
  preview: (tile: TileId) => SurfacePatch,
  pending?: ReadonlySet<string>,
): readonly SurfacePatch[] => {
  const old = new Map(previous.map((patch) => [tileKey(patch.tile), patch]));
  const cut = new Map<string, TileId>();
  for (const { tile } of desired) {
    let covering = tile;
    for (let parent = tileParent(tile); parent; parent = tileParent(parent))
      if (
        old.has(tileKey(parent)) &&
        (!pending || pending.has(tileKey(parent)))
      ) {
        covering = parent;
        break;
      }
    cut.set(tileKey(covering), covering);
  }
  // Split within available slots so newly exposed regions always keep a fill.
  for (const [key, tile] of cut) {
    if (cut.size + 3 > limit) break;
    if (!descendants.has(key)) continue;
    cut.delete(key);
    for (const child of tileChildren(tile)) cut.set(tileKey(child), child);
  }
  return [...cut].map(
    ([key, tile]) => available(key) ?? old.get(key) ?? preview(tile),
  );
};

export type SurfaceDrawSet = Omit<SurfaceSelection, "visible"> & {
  readonly rasterLayers?: readonly (readonly RasterImage[])[];
  readonly rasterTargets?: readonly (readonly TileId[])[];
  readonly rasterPending?: boolean;
};

export type SurfaceMember = SceneStreamedMember<SurfaceDrawSet> & {
  /** Replace a source in an existing layer, preserving its tile size and capacity. */
  setRasterSource(layer: number, source: RasterSource): void;
};

const sourcesCanOverlap = (first: RasterSource, second: RasterSource) => {
  const a = first.coverage;
  const b = second.coverage;
  if (!a || !b) return true;
  if (a.north <= b.south || b.north <= a.south) return false;
  // Wrapped bounds may overlap on either side of the antimeridian.
  return (
    a.east < a.west || b.east < b.west || (a.east > b.west && b.east > a.west)
  );
};

const createRasterSlot = (
  context: SceneStreamedMemberContext,
  initial: RasterSource,
) => {
  let source = initial;
  let imagery = createRasterImagery(context, source);
  let fallback: readonly RasterImage[] | undefined;
  let updated = false;
  let retiredProgress = 0;
  return {
    replace(next: RasterSource) {
      if (source === next) return false;
      if (
        next.tileSize !== initial.tileSize ||
        next.maximumTiles > initial.maximumTiles
      ) {
        throw new RangeError(
          "Replacement raster source exceeds the existing layer layout",
        );
      }
      const replacement = createRasterImagery(context, next);
      fallback = sourcesCanOverlap(source, next)
        ? (fallback ?? imagery.images())
        : undefined;
      retiredProgress += imagery.work().progressSerial;
      imagery.dispose();
      source = next;
      imagery = replacement;
      updated = false;
      return true;
    },
    update(
      patches: readonly RasterSurface[],
      camera?: SceneCamera,
      finer?: readonly RasterSurface[],
      acceptsTile?: (tile: TileId) => boolean,
    ) {
      imagery.update(patches, camera, finer, acceptsTile);
      updated = true;
      if (!camera) fallback = undefined;
    },
    finishTransition: () => imagery.finishTransition(),
    targets: () => imagery.targets(),
    needsSubdivision: (patch: RasterSurface, camera: SceneCamera) =>
      imagery.needsSubdivision(patch, camera),
    images() {
      if (fallback && updated && imagery.work().operations === 0)
        fallback = undefined;
      return fallback ?? imagery.images();
    },
    work() {
      const work = imagery.work();
      return { ...work, progressSerial: retiredProgress + work.progressSerial };
    },
    dispose() {
      fallback = undefined;
      imagery.dispose();
    },
  };
};

export const createSurfaceMember = (
  context: SceneStreamedMemberContext,
  options: SurfaceMemberOptions,
): SurfaceMember => {
  const imagery = (options.rasterLayers ?? []).map((source) =>
    createRasterSlot(context, source),
  );
  const geometry = createLruCache<string, SurfacePatch>({
    maxBytes: options.cacheBytes ?? 32 * 1024 * 1024,
  });
  const remember = (key: string, patch: SurfacePatch) =>
    geometry.set(
      key,
      patch,
      patch.offsets.byteLength +
        patch.uvs.byteLength +
        patch.scenePositions.byteLength +
        (patch.validHeights?.byteLength ?? 0) +
        (patch.renderedPositions?.byteLength ?? 0),
    );
  const patchFor = (tile: TileId): SurfacePatch => {
    const key = tileKey(tile);
    const cached = geometry.get(key);
    if (cached) return cached;
    const patch = tessellatePatch(options.frame, tile, options.geometry);
    remember(key, patch);
    return patch;
  };
  const cutoff = options.maximumErrorCssPx ?? 1;
  let camera: SceneCamera | undefined;
  let selectedFor: SceneCamera | undefined;
  let selection: SurfaceDrawSet = EMPTY;
  let rootError = 0;
  let qualityFraction = 1;
  let selectedFraction = -1;
  let active = true;
  let disposed = false;

  const source = options.source;
  const resident = new Map<string, SurfacePatch>();
  let demanded = new Map<string, TileId>();
  let progress = 0;
  let publishedProgress = -1;
  let complete: readonly SurfacePatch[] = [];
  let waitingForImagery = false;
  let waitingForCoverage = false;
  const previews = new Map<string, SurfacePatch>();
  const preview = (tile: TileId): SurfacePatch => {
    const key = tileKey(tile);
    const existing = previews.get(key);
    if (existing) return existing;
    const patch = tessellatePatch(options.frame, tile, {
      segments: complete[0]?.segments ?? options.geometry?.segments,
      // The interim mesh provides coverage without reporting invented terrain heights.
      height: () => undefined,
    });
    previews.set(key, patch);
    return patch;
  };
  const rasterPending = () =>
    imagery.some((layer) => layer.work().operations > 0);
  const requests =
    source &&
    context.memory.admission.createOwner({
      concurrency: context.memory.admission.capacity(),
      retryLimit: source.shouldRetry ? 2 : 1,
      shouldRetry: source.shouldRetry,
      operation: (key) => source.request(demanded.get(key)!),
      onLoaded(key, patch) {
        if (tileKey(patch.tile) === key) resident.set(key, patch);
        progress += 1;
        context.scheduleRender();
      },
      onFailed() {
        progress += 1;
        context.scheduleRender();
      },
      onChange: context.onWorkChange,
    });
  const nodeFor = (tile: TileId): SurfaceNode => {
    if (!source) return patchFor(tile);
    const key = tileKey(tile);
    return resident.get(key) ?? geometry.get(key) ?? source.describe(tile);
  };
  const readSourceCut = (desired: readonly SurfaceNode[]) => {
    demanded = new Map(desired.length ? [[rootKey, ROOT]] : []);
    for (const node of desired) demanded.set(tileKey(node.tile), node.tile);
    for (const [key, patch] of resident) {
      if (!demanded.has(key)) {
        resident.delete(key);
        remember(key, patch);
      }
    }
    const missing: string[] = [];
    for (const key of demanded.keys()) {
      if (resident.has(key)) continue;
      const cached = geometry.get(key);
      if (cached) {
        geometry.delete(key);
        resident.set(key, cached);
      } else {
        missing.push(key);
      }
    }
    return {
      ready: desired.every(({ tile }) => resident.has(tileKey(tile))),
      missing,
    };
  };

  return {
    setSceneCamera(next) {
      camera = next;
    },
    setRasterSource(index, next) {
      if (disposed) return;
      const layer = imagery[index];
      if (!layer) throw new RangeError(`No raster layer at index ${index}`);
      if (layer.replace(next)) {
        selectedFor = undefined;
        context.scheduleRender();
      }
    },
    setActive(next) {
      active = next;
      if (!active) {
        selection = EMPTY;
        complete = [];
        previews.clear();
        waitingForImagery = false;
        waitingForCoverage = false;
        rootError = 0;
        selectedFor = undefined;
        if (requests) requests.want(readSourceCut([]).missing);
        for (const layer of imagery) layer.update([]);
      }
    },
    prepareFrame() {
      if (
        !camera ||
        !active ||
        (selectedFor === camera &&
          selectedFraction === qualityFraction &&
          publishedProgress === progress &&
          !waitingForCoverage &&
          (!waitingForImagery || rasterPending()))
      )
        return;
      selectedFor = camera;
      selectedFraction = qualityFraction;
      publishedProgress = progress;
      const view = camera;
      const selectionOptions = {
        maximumPatches: options.maximumPatches,
        maximumZoom: options.maximumZoom,
        maximumDataZoom: options.maximumDataZoom,
        maximumErrorCssPx: cutoff / Math.max(0.05, qualityFraction),
        refine: options.refineForImagery
          ? (patch: RasterSurface) =>
              imagery.some((layer) => layer.needsSubdivision(patch, view))
          : undefined,
      };
      const planes = cullingPlanes(camera);
      const eye = sceneToEcef(options.frame, camera.eye);
      const visibility = new Map<string, boolean>();
      const acceptsTile = (tile: TileId) => {
        const key = tileKey(tile);
        const cached = visibility.get(key);
        if (cached !== undefined) return cached;
        const node = nodeFor(tile);
        const visible =
          boxIntersectsPlanes(node.bounds, planes) &&
          (!node.occludee || !isBelowHorizon(eye, node.occludee));
        visibility.set(key, visible);
        return visible;
      };
      if (source) {
        const desired = selectSurfacePatches(options.frame, camera, {
          ...selectionOptions,
          patch: nodeFor,
        });
        const terrainTargets = imagery.length ? desired.visible : desired.drawn;
        const { ready, missing } = readSourceCut(terrainTargets);
        const previous = options.presentedPatches?.() ?? complete;
        const partial =
          imagery.length > 0 &&
          !ready &&
          desired.visible.some(({ tile }) => resident.has(tileKey(tile)));
        const preserved = partial
          ? previous.filter(({ tile }) => tile.z > 0)
          : previous;
        const descendants = indexCoverageDescendants(preserved, ({ tile }) =>
          tileAncestorKeys(tile),
        );
        const keepFiner =
          imagery.length > 0 &&
          desired.drawn.some(({ tile }) => descendants.has(tileKey(tile)));
        const pendingParents = partial
          ? new Set(
              desired.drawn.flatMap(({ tile }) =>
                resident.has(tileKey(tile)) ? [] : [...tileAncestorKeys(tile)],
              ),
            )
          : undefined;
        const retained =
          (partial || preserved.length) &&
          desired.drawn.length &&
          (!ready || keepFiner)
            ? fallbackCoverage(
                preserved,
                desired.drawn,
                descendants,
                options.maximumPatches ?? 4096,
                (key) => resident.get(key) ?? geometry.get(key),
                preview,
                pendingParents,
              )
            : undefined;
        for (const layer of imagery)
          layer.update(desired.visible, camera, retained, acceptsTile);
        requests?.want(missing);
        const pending = rasterPending();
        waitingForImagery = keepFiner && pending;
        const shown = new Set(previous.map(({ tile }) => tileKey(tile)));
        const filling =
          !!options.presentedPatches &&
          keepFiner &&
          (retained?.some(({ tile }) => !shown.has(tileKey(tile))) ?? false);
        if (filling && !waitingForCoverage) context.scheduleRender();
        waitingForCoverage = filling;
        let drawn: readonly SurfacePatch[];
        if (retained && (!ready || waitingForImagery || filling)) {
          drawn = retained;
        } else if (ready) {
          complete = desired.drawn.map(({ tile }) => {
            const key = tileKey(tile);
            return resident.get(key) ?? geometry.get(key) ?? preview(tile);
          });
          drawn = complete;
          for (const layer of imagery) layer.finishTransition();
        } else {
          const root = resident.get(rootKey);
          drawn = root ? [root] : [];
        }
        const usedPreviews = new Set(drawn.map(({ tile }) => tileKey(tile)));
        for (const key of previews.keys())
          if (!usedPreviews.has(key)) previews.delete(key);
        selection = {
          drawn,
          visited: desired.visited,
          frustumCulled: desired.frustumCulled,
          horizonCulled: desired.horizonCulled,
        };
      } else {
        const desired = selectSurfacePatches(options.frame, camera, {
          ...selectionOptions,
          patch: patchFor,
        });
        const previous = options.presentedPatches?.() ?? [];
        const descendants = indexCoverageDescendants(previous, ({ tile }) =>
          tileAncestorKeys(tile),
        );
        const coarsening = desired.drawn.some(({ tile }) =>
          descendants.has(tileKey(tile)),
        );
        const fallback = coarsening
          ? fallbackCoverage(
              previous,
              desired.drawn,
              descendants,
              options.maximumPatches ?? 4096,
              (key) => geometry.get(key),
              patchFor,
            )
          : undefined;
        const shown = new Set(previous.map(({ tile }) => tileKey(tile)));
        const filling =
          fallback?.some(({ tile }) => !shown.has(tileKey(tile))) ?? false;
        if (filling && !waitingForCoverage) context.scheduleRender();
        waitingForCoverage = filling;
        for (const layer of imagery)
          layer.update(
            desired.visible,
            camera,
            filling ? fallback : undefined,
            acceptsTile,
          );
        selection = {
          drawn: filling ? fallback! : desired.drawn,
          visited: desired.visited,
          frustumCulled: desired.frustumCulled,
          horizonCulled: desired.horizonCulled,
        };
      }
      if (source ? demanded.size > 0 : selection.drawn.length > 0) {
        const root = nodeFor(ROOT);
        rootError = projectedErrorCssPx(
          camera,
          root.geometricError,
          distanceToBox(root.surfaceBounds, camera.eye),
        );
      } else {
        rootError = 0;
      }
    },
    drawSet: () =>
      imagery.length
        ? {
            ...selection,
            rasterLayers: imagery.map((layer) => layer.images()),
            rasterTargets: imagery.map((layer) => layer.targets()),
            rasterPending: rasterPending(),
          }
        : selection,
    governorInputs() {
      const importance =
        rootError > 0 ? importanceFromRootSseCssPx(rootError, cutoff) : CULLED;
      const pageBytes = rootError > 0 ? options.rendererBytes : 0;
      const counts = requests?.counts();
      const rasterWork = imagery.reduce(
        (total, layer) => {
          const work = layer.work();
          return {
            operations: total.operations + work.operations,
            progressSerial: total.progressSerial + work.progressSerial,
            physical: total.physical + work.physical,
          };
        },
        { operations: 0, progressSerial: 0, physical: 0 },
      );
      return {
        projectedImportance: importance,
        qualityDemand: rootError > cutoff ? 1 : 0,
        memoryDemand: { minimumBytes: pageBytes, desiredBytes: pageBytes },
        residentBytes: 0,
        work: {
          operations:
            (counts
              ? counts.queued + counts.retrying + counts.wantedReading
              : 0) + rasterWork.operations,
          progressSerial: progress + rasterWork.progressSerial,
        },
        physicalTileOperations: (counts?.physical ?? 0) + rasterWork.physical,
        physicalHierarchyOperations: 0,
      };
    },
    applyAllocation(next) {
      qualityFraction = next.qualityFraction;
    },
    beginInteraction() {},
    endInteraction() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      camera = selectedFor = undefined;
      selection = EMPTY;
      complete = [];
      previews.clear();
      requests?.dispose();
      for (const layer of imagery) layer.dispose();
      resident.clear();
      geometry.clear();
      demanded.clear();
    },
  };
};

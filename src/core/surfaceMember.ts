import { createLruCache } from "./lru";
import { distanceToBox } from "./orientedBox";
import {
  createRasterImagery,
  type RasterImage,
  type RasterSource,
  type RasterSurface,
} from "./rasterImagery";
import type { RequestStage } from "./requestAdmission";
import { projectedErrorCssPx, type SceneCamera } from "./sceneCamera";
import type { SceneFrame } from "./sceneFrame";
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
import { tileKey, tileParent, type TileId } from "./webMercator";

export type SurfaceGeometrySource = {
  /** A conservative description available synchronously for traversal. */
  describe(tile: TileId): SurfaceNode;
  /** Return the first stage for this tile, such as network followed by compute. */
  request(tile: TileId): RequestStage<SurfacePatch>;
  /** Retry a transient source failure once while the tile is needed. */
  shouldRetry?(error: unknown): boolean;
};

export type SurfaceMemberOptions = Omit<SurfaceSelectionOptions, "patch"> & {
  readonly frame: SceneFrame;
  readonly geometry?: PatchOptions;
  readonly source?: SurfaceGeometrySource;
  readonly rasterLayers?: readonly RasterSource[];
  readonly cacheBytes?: number;
  /** Renderer demand for the layer's current page layout. */
  readonly rendererBytes: number;
};

const EMPTY: SurfaceSelection = {
  drawn: [],
  visited: 0,
  frustumCulled: 0,
  horizonCulled: 0,
};

const ROOT = { z: 0, x: 0, y: 0 } as const;
const rootKey = tileKey(ROOT);

const covers = (
  drawn: readonly SurfacePatch[],
  desired: readonly SurfaceNode[],
) => {
  const previous = new Set(drawn.map(({ tile }) => tileKey(tile)));
  return desired.every(({ tile }) => {
    for (
      let ancestor: TileId | undefined = tile;
      ancestor;
      ancestor = tileParent(ancestor)
    ) {
      if (previous.has(tileKey(ancestor))) return true;
    }
    return false;
  });
};

export type SurfaceDrawSet = SurfaceSelection & {
  readonly rasterLayers?: readonly (readonly RasterImage[])[];
  readonly rasterPending?: boolean;
};

export type SurfaceMember = SceneStreamedMember<SurfaceDrawSet> & {
  /** Replace a source in an existing layer, preserving its tile size and capacity. */
  setRasterSource(layer: number, source: RasterSource): void;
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
      fallback ??= imagery.images();
      retiredProgress += imagery.work().progressSerial;
      imagery.dispose();
      source = next;
      imagery = replacement;
      updated = false;
      return true;
    },
    update(patches: readonly RasterSurface[], camera?: SceneCamera) {
      imagery.update(patches, camera);
      updated = true;
      if (!camera) fallback = undefined;
    },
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
  let selection = EMPTY;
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
  const readSourceCut = (
    desired: readonly SurfaceNode[],
  ): readonly SurfacePatch[] => {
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
    requests?.want(missing);

    const ready = desired.map(({ tile }) => resident.get(tileKey(tile)));
    if (ready.every((patch) => patch !== undefined)) return ready;
    if (selection.drawn.length && covers(selection.drawn, desired))
      return selection.drawn;
    const root = resident.get(rootKey);
    return root ? [root] : [];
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
        rootError = 0;
        selectedFor = undefined;
        if (requests) readSourceCut([]);
        for (const layer of imagery) layer.update([]);
      }
    },
    prepareFrame() {
      if (
        !camera ||
        !active ||
        (selectedFor === camera &&
          selectedFraction === qualityFraction &&
          publishedProgress === progress)
      )
        return;
      selectedFor = camera;
      selectedFraction = qualityFraction;
      publishedProgress = progress;
      const selectionOptions = {
        maximumPatches: options.maximumPatches,
        maximumZoom: options.maximumZoom,
        maximumDataZoom: options.maximumDataZoom,
        maximumErrorCssPx: cutoff / Math.max(0.05, qualityFraction),
      };
      let rasterCut: readonly SurfaceNode[];
      if (source) {
        const desired = selectSurfacePatches(options.frame, camera, {
          ...selectionOptions,
          patch: nodeFor,
        });
        selection = { ...desired, drawn: readSourceCut(desired.drawn) };
        rasterCut = desired.drawn;
      } else {
        selection = selectSurfacePatches(options.frame, camera, {
          ...selectionOptions,
          patch: patchFor,
        });
        rasterCut = selection.drawn;
      }
      // The next terrain cut and its imagery can stream together.
      for (const layer of imagery) layer.update(rasterCut, camera);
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
            rasterPending: imagery.some((layer) => layer.work().operations > 0),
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
      requests?.dispose();
      for (const layer of imagery) layer.dispose();
      resident.clear();
      geometry.clear();
      demanded.clear();
    },
  };
};

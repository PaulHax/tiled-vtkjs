import { createLruCache } from "./lru";
import { distanceToBox } from "./orientedBox";
import { projectedErrorCssPx, type SceneCamera } from "./sceneCamera";
import type { SceneFrame } from "./sceneFrame";
import {
  CULLED,
  importanceFromRootSseCssPx,
  type SceneStreamedMember,
} from "./streamedMember";
import {
  tessellatePatch,
  type PatchOptions,
  type SurfacePatch,
} from "./surfacePatch";
import {
  selectSurfacePatches,
  type SurfaceSelection,
  type SurfaceSelectionOptions,
} from "./surfaceSelection";
import { tileKey, type TileId } from "./webMercator";

export type SurfaceMemberOptions = Omit<SurfaceSelectionOptions, "patch"> & {
  readonly frame: SceneFrame;
  readonly geometry?: PatchOptions;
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

export const createSurfaceMember = (
  options: SurfaceMemberOptions,
): SceneStreamedMember<SurfaceSelection> => {
  const geometry = createLruCache<string, SurfacePatch>({
    maxBytes: options.cacheBytes ?? 32 * 1024 * 1024,
  });
  const patchFor = (tile: TileId): SurfacePatch => {
    const key = tileKey(tile);
    const cached = geometry.get(key);
    if (cached) return cached;
    const patch = tessellatePatch(options.frame, tile, options.geometry);
    geometry.set(
      key,
      patch,
      patch.offsets.byteLength +
        patch.uvs.byteLength +
        patch.scenePositions.byteLength,
    );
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

  return {
    setSceneCamera(next) {
      camera = next;
    },
    setActive(next) {
      active = next;
      if (!active) {
        selection = EMPTY;
        rootError = 0;
        selectedFor = undefined;
      }
    },
    prepareFrame() {
      if (
        !camera ||
        !active ||
        (selectedFor === camera && selectedFraction === qualityFraction)
      )
        return;
      selectedFor = camera;
      selectedFraction = qualityFraction;
      selection = selectSurfacePatches(options.frame, camera, {
        patch: patchFor,
        maximumPatches: options.maximumPatches,
        maximumZoom: options.maximumZoom,
        maximumDataZoom: options.maximumDataZoom,
        maximumErrorCssPx: cutoff / Math.max(0.05, qualityFraction),
      });
      if (selection.drawn.length) {
        const root = patchFor({ z: 0, x: 0, y: 0 });
        rootError = projectedErrorCssPx(
          camera,
          root.geometricError,
          distanceToBox(root.surfaceBounds, camera.eye),
        );
      } else {
        rootError = 0;
      }
    },
    drawSet: () => selection,
    governorInputs() {
      const importance =
        rootError > 0 ? importanceFromRootSseCssPx(rootError, cutoff) : CULLED;
      const pageBytes = selection.drawn.length ? options.rendererBytes : 0;
      return {
        projectedImportance: importance,
        qualityDemand: rootError > cutoff ? 1 : 0,
        memoryDemand: { minimumBytes: pageBytes, desiredBytes: pageBytes },
        residentBytes: 0,
        work: { operations: 0, progressSerial: 0 },
        physicalTileOperations: 0,
        physicalHierarchyOperations: 0,
      };
    },
    applyAllocation(next) {
      qualityFraction = next.qualityFraction;
    },
    beginInteraction() {},
    endInteraction() {},
    dispose() {
      active = false;
      camera = selectedFor = undefined;
      selection = EMPTY;
      geometry.clear();
    },
  };
};

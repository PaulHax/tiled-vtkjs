import { isBelowHorizon } from "./horizon";
import { boxIntersectsPlanes, distanceToBox } from "./orientedBox";
import {
  cullingPlanes,
  projectedErrorCssPx,
  type SceneCamera,
} from "./sceneCamera";
import { sceneToEcef, type SceneFrame } from "./sceneFrame";
import type { SurfacePatch } from "./surfacePatch";
import { tileChildren, type TileId } from "./webMercator";

export type SurfaceSelectionOptions = {
  /** Largest acceptable projected error in CSS pixels. */
  readonly maximumErrorCssPx?: number;
  readonly maximumZoom?: number;
  readonly maximumPatches?: number;
  /** Returns the patch for a tile, typically from a cache. */
  readonly patch: (tile: TileId) => SurfacePatch;
};

export type SurfaceSelection = {
  readonly drawn: readonly SurfacePatch[];
  readonly visited: number;
  readonly frustumCulled: number;
  readonly horizonCulled: number;
};

/**
 * Picks the patches to draw. A patch refines while the largest of its data,
 * curvature, and f32 precision errors projects above the target, so coarse
 * patches stay round from a whole-earth view and patches keep splitting near
 * the eye until centimeter views are stable.
 */
export const selectSurfacePatches = (
  frame: SceneFrame,
  camera: SceneCamera,
  options: SurfaceSelectionOptions,
): SurfaceSelection => {
  const maximumError = options.maximumErrorCssPx ?? 1;
  const maximumZoom = options.maximumZoom ?? 24;
  const maximumPatches = options.maximumPatches ?? 4096;
  const planes = cullingPlanes(camera);
  const cameraEcef = sceneToEcef(frame, camera.eye);
  const drawn: SurfacePatch[] = [];
  let visited = 0;
  let frustumCulled = 0;
  let horizonCulled = 0;

  const visit = (tile: TileId) => {
    visited += 1;
    const patch = options.patch(tile);
    if (!boxIntersectsPlanes(patch.bounds, planes)) {
      frustumCulled += 1;
      return;
    }
    if (patch.occludee && isBelowHorizon(cameraEcef, patch.occludee)) {
      horizonCulled += 1;
      return;
    }
    const error = projectedErrorCssPx(
      camera,
      patch.geometricError,
      distanceToBox(patch.surfaceBounds, camera.eye),
    );
    if (
      error > maximumError &&
      tile.z < maximumZoom &&
      drawn.length + 4 <= maximumPatches
    ) {
      for (const child of tileChildren(tile)) visit(child);
    } else {
      drawn.push(patch);
    }
  };
  visit({ z: 0, x: 0, y: 0 });
  return { drawn, visited, frustumCulled, horizonCulled };
};

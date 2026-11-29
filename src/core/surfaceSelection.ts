import { isBelowHorizon } from "./horizon";
import { wholeAtLeast } from "./numeric";
import { boxIntersectsPlanes, distanceToBox } from "./orientedBox";
import {
  cullingPlanes,
  projectedErrorCssPx,
  type SceneCamera,
} from "./sceneCamera";
import { sceneToEcef, type SceneFrame } from "./sceneFrame";
import type { SurfacePatch } from "./surfacePatch";
import { tileChildren, type TileId } from "./webMercator";

/** Conservative bounds and error available before a patch has loaded. */
export type SurfaceNode = Pick<
  SurfacePatch,
  "tile" | "bounds" | "surfaceBounds" | "occludee" | "errors" | "geometricError"
>;

export type SurfaceSelectionOptions<Node extends SurfaceNode = SurfacePatch> = {
  /** Largest acceptable projected error in CSS pixels. */
  readonly maximumErrorCssPx?: number;
  /** Maximum geometry zoom, including subdivisions of the finest source tile. */
  readonly maximumZoom?: number;
  /** Highest zoom that adds source samples. Beyond it, data error is irreducible. */
  readonly maximumDataZoom?: number;
  readonly maximumPatches?: number;
  /** Additional subdivision required by a draped source. */
  readonly refine?: (patch: Node) => boolean;
  /** Returns the patch for a tile, typically from a cache. */
  readonly patch: (tile: TileId) => Node;
};

export type SurfaceSelection<Node extends SurfaceNode = SurfacePatch> = {
  readonly drawn: readonly Node[];
  /** Patches that can require imagery or elevation at the current view. */
  readonly visible: readonly Node[];
  readonly visited: number;
  readonly frustumCulled: number;
  readonly horizonCulled: number;
};

/**
 * Picks patches by projected source, curvature, and precision error. Beyond
 * the finest source level, subdivision can only improve curvature and precision.
 */
export const selectSurfacePatches = <Node extends SurfaceNode>(
  frame: SceneFrame,
  camera: SceneCamera,
  options: SurfaceSelectionOptions<Node>,
): SurfaceSelection<Node> => {
  const maximumError = options.maximumErrorCssPx ?? 1;
  const maximumZoom = options.maximumZoom ?? 24;
  const maximumDataZoom = options.maximumDataZoom ?? maximumZoom;
  const maximumPatches = wholeAtLeast(
    "maximumPatches",
    options.maximumPatches ?? 4096,
    1,
  );
  const planes = cullingPlanes(camera);
  const cameraEcef = sceneToEcef(frame, camera.eye);
  const drawn: Node[] = [];
  const visible: Node[] = [];
  let visited = 0;
  let frustumCulled = 0;
  let horizonCulled = 0;

  const visiblePatches = (tiles: readonly TileId[]) => {
    const patches: Node[] = [];
    for (const tile of tiles) {
      visited += 1;
      const patch = options.patch(tile);
      if (!boxIntersectsPlanes(patch.bounds, planes)) {
        frustumCulled += 1;
      } else if (patch.occludee && isBelowHorizon(cameraEcef, patch.occludee)) {
        horizonCulled += 1;
      } else {
        patches.push(patch);
      }
    }
    return patches;
  };

  const pending = visiblePatches([{ z: 0, x: 0, y: 0 }]);
  while (pending.length) {
    const patch = pending.pop()!;
    const error = projectedErrorCssPx(
      camera,
      Math.max(
        patch.tile.z < maximumDataZoom ? patch.errors.data : 0,
        patch.errors.chordSag,
        patch.errors.precision,
      ),
      distanceToBox(patch.surfaceBounds, camera.eye),
    );
    if (
      patch.tile.z < maximumZoom &&
      (error > maximumError || options.refine?.(patch))
    ) {
      const frustumBefore = frustumCulled;
      const tiles = tileChildren(patch.tile);
      const children = visiblePatches(tiles);
      // A coarse patch can provide emergency geometry coverage during a
      // handoff even when its finer surface lies outside the view.
      if (frustumCulled - frustumBefore === tiles.length) {
        drawn.push(patch);
        continue;
      }
      if (
        children.length > 0 &&
        drawn.length + pending.length + children.length <= maximumPatches
      ) {
        pending.push(...children.reverse());
        continue;
      }
    }
    drawn.push(patch);
    visible.push(patch);
  }
  return { drawn, visible, visited, frustumCulled, horizonCulled };
};

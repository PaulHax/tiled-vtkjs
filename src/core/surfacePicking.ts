import { scenePoint, type ScenePoint } from "./frames";
import type { Vec3 } from "./geometry";
import { boxIntersectsRay } from "./orientedBox";
import { triangleHit } from "./rayTriangle";
import { rayThroughCssPixel, type SceneCamera } from "./sceneCamera";
import type { SurfacePatch } from "./surfacePatch";

export type SurfaceHit = {
  readonly patch: SurfacePatch;
  readonly scenePoint: ScenePoint;
  readonly rayDepth: number;
};

const pointAt = (positions: Float64Array, index: number): Vec3 => [
  positions[index * 3]!,
  positions[index * 3 + 1]!,
  positions[index * 3 + 2]!,
];

/** Pick the nearest ground triangle of the patches submitted for this camera. */
export const pickSurface = (
  camera: SceneCamera,
  patches: Iterable<SurfacePatch>,
  cssX: number,
  cssY: number,
): SurfaceHit | undefined => {
  const [left, top, width, height] = camera.projection.viewport;
  if (
    cssX < left ||
    cssX >= left + width ||
    cssY < top ||
    cssY >= top + height
  ) {
    return undefined;
  }
  const ray = rayThroughCssPixel(camera, cssX, cssY);
  const minimumDepth =
    camera.near /
    (ray.direction[0] * camera.forward[0] +
      ray.direction[1] * camera.forward[1] +
      ray.direction[2] * camera.forward[2]);
  let nearest = Number.POSITIVE_INFINITY;
  let selected: SurfacePatch | undefined;
  let nearestHasData = false;
  const test = (a: Vec3, b: Vec3, c: Vec3, hasData: boolean) => {
    const hit = triangleHit(ray.origin, ray.direction, a, b, c);
    if (!hit || hit.depth < minimumDepth || hit.depth >= nearest) return;
    nearest = hit.depth;
    nearestHasData = hasData;
  };
  for (const patch of patches) {
    if (!boxIntersectsRay(patch.surfaceBounds, ray, nearest)) continue;
    const previous = nearest;
    const stride = patch.segments + 3;
    // The outer ring covers seams and missing polar data. Only the interior
    // grid has ground samples. Match the diagonal used by the surface mapper.
    for (let row = 1; row <= patch.segments; row += 1) {
      for (let col = 1; col <= patch.segments; col += 1) {
        const i = row * stride + col;
        const a = pointAt(patch.scenePositions, i);
        const b = pointAt(patch.scenePositions, i + 1);
        const c = pointAt(patch.scenePositions, i + stride + 1);
        const d = pointAt(patch.scenePositions, i + stride);
        const mask = patch.validHeights;
        const cell = (row - 1) * (patch.segments + 1) + col - 1;
        const following = cell + patch.segments + 1;
        const diagonal = !mask || Boolean(mask[cell] && mask[following + 1]);
        test(a, b, c, diagonal && (!mask || Boolean(mask[cell + 1])));
        test(a, c, d, diagonal && (!mask || Boolean(mask[following])));
      }
    }
    if (nearest < previous) selected = patch;
  }
  // The rendered ellipsoid fills a no-data hole, but that fallback is not a
  // height sample. It still occludes any valid terrain farther along the ray.
  if (!selected || !nearestHasData) return undefined;
  const [x, y, z] = ray.origin;
  const [dx, dy, dz] = ray.direction;
  return {
    patch: selected,
    rayDepth: nearest,
    scenePoint: scenePoint(
      x + dx * nearest,
      y + dy * nearest,
      z + dz * nearest,
    ),
  };
};

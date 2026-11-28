import { scenePoint, type ScenePoint } from "./frames";
import type { Vec3 } from "./geometry";
import { boxIntersectsRay } from "./orientedBox";
import { triangleHit } from "./rayTriangle";
import { rayThroughCssPixel, type SceneCamera } from "./sceneCamera";
import {
  isSurfaceClipped,
  type SurfaceClipLayout,
  type SurfaceClipRange,
} from "./surfaceClipping";
import { tileKey } from "./webMercator";
import type { SurfacePatch } from "./surfacePatch";

export type SurfaceHit = {
  readonly patch: SurfacePatch;
  readonly scenePoint: ScenePoint;
  readonly drawnPoint: ScenePoint;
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
  clipping?: SurfaceClipLayout,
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
  let canonicalPoint: Vec3 | undefined;
  const test = (
    patch: SurfacePatch,
    i: number,
    j: number,
    k: number,
    hasData: boolean,
    range: SurfaceClipRange | undefined,
  ) => {
    const drawn = patch.renderedPositions ?? patch.scenePositions;
    const hit = triangleHit(
      ray.origin,
      ray.direction,
      pointAt(drawn, i),
      pointAt(drawn, j),
      pointAt(drawn, k),
    );
    if (!hit || hit.depth < minimumDepth || hit.depth >= nearest) return;
    nearest = hit.depth;
    const uv = (axis: number) => {
      const a = patch.uvs[i * 2 + axis]!;
      const b = patch.uvs[j * 2 + axis]!;
      const c = patch.uvs[k * 2 + axis]!;
      return Math.fround(a + hit.u * (b - a) + hit.v * (c - a));
    };
    nearestHasData =
      hasData &&
      !(clipping && range && isSurfaceClipped(clipping, range, uv(0), uv(1)));
    canonicalPoint = undefined;
    if (nearestHasData && patch.renderedPositions) {
      const a = pointAt(patch.scenePositions, i);
      const b = pointAt(patch.scenePositions, j);
      const c = pointAt(patch.scenePositions, k);
      const { u, v } = hit;
      canonicalPoint = [
        a[0] + u * (b[0] - a[0]) + v * (c[0] - a[0]),
        a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]),
        a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]),
      ];
    }
  };
  for (const patch of patches) {
    if (!boxIntersectsRay(patch.surfaceBounds, ray, nearest)) continue;
    const previous = nearest;
    const stride = patch.segments + 3;
    const range = clipping?.ranges.get(tileKey(patch.tile));
    // The outer ring covers seams and missing polar data. Only the interior
    // grid has ground samples. Match the diagonal used by the surface mapper.
    for (let row = 1; row <= patch.segments; row += 1) {
      for (let col = 1; col <= patch.segments; col += 1) {
        const i = row * stride + col;
        const mask = patch.validHeights;
        const cell = (row - 1) * (patch.segments + 1) + col - 1;
        const following = cell + patch.segments + 1;
        const diagonal = !mask || Boolean(mask[cell] && mask[following + 1]);
        test(
          patch,
          i,
          i + 1,
          i + stride + 1,
          diagonal && (!mask || Boolean(mask[cell + 1])),
          range,
        );
        test(
          patch,
          i,
          i + stride + 1,
          i + stride,
          diagonal && (!mask || Boolean(mask[following])),
          range,
        );
      }
    }
    if (nearest < previous) selected = patch;
  }
  // The rendered ellipsoid fills a no-data hole, but that fallback is not a
  // height sample. A removed footprint also cannot give a ground pick on
  // the other side of the globe.
  if (!selected || !nearestHasData) return undefined;
  const [x, y, z] = ray.origin;
  const [dx, dy, dz] = ray.direction;
  const drawnPoint = scenePoint(
    x + dx * nearest,
    y + dy * nearest,
    z + dz * nearest,
  );
  return {
    patch: selected,
    rayDepth: nearest,
    scenePoint: canonicalPoint ? scenePoint(...canonicalPoint) : drawnPoint,
    drawnPoint,
  };
};

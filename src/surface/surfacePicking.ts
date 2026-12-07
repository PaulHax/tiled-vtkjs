import { WGS84_B } from "../core/ellipsoid";
import { scenePoint, type ScenePoint } from "../core/frames";
import { sceneToGeodetic, sceneUp, type SceneFrame } from "../core/sceneFrame";
import type { Vec3 } from "../core/geometry";
import {
  boxIntersectsRay,
  orientedBoxOfPoints,
  type OrientedBox,
} from "../core/orientedBox";
import { triangleHit } from "../core/rayTriangle";
import {
  containsScenePixel,
  rayNearDepth,
  rayThroughCssPixel,
  type SceneCamera,
  type Ray,
} from "../core/sceneCamera";
import {
  isSurfaceClipped,
  type SurfaceClipLayout,
  type SurfaceClipRange,
} from "./surfaceClipping";
import { tileKey } from "../core/webMercator";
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

const rowsPerBand = 4;
const pickBands = new WeakMap<Float64Array, OrientedBox[]>();

const bandsForPatch = (patch: SurfacePatch): OrientedBox[] => {
  const positions = patch.renderedPositions ?? patch.scenePositions;
  const cached = pickBands.get(positions);
  if (cached) return cached;
  const bands: OrientedBox[] = [];
  const stride = patch.segments + 3;
  for (let row = 1; row <= patch.segments; row += rowsPerBand) {
    const last = Math.min(row + rowsPerBand, patch.segments + 1);
    // Each strip includes both rows bordering its outermost triangle cells.
    const vertices = positions.subarray(
      3 * (row * stride + 1),
      3 * (last * stride + patch.segments + 2),
    );
    bands.push(orientedBoxOfPoints(vertices, patch.surfaceBounds.axes));
  }
  pickBands.set(positions, bands);
  return bands;
};

const pickSurfaceRay = (
  ray: Ray,
  patches: Iterable<SurfacePatch>,
  minimumDepth: number,
  maximumDepth = Number.POSITIVE_INFINITY,
  clipping?: SurfaceClipLayout,
): SurfaceHit | undefined => {
  let nearest = maximumDepth;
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
    const bands = patch.segments > rowsPerBand ? bandsForPatch(patch) : null;
    for (let first = 1; first <= patch.segments; first += rowsPerBand) {
      if (
        bands &&
        !boxIntersectsRay(bands[(first - 1) / rowsPerBand]!, ray, nearest)
      )
        continue;
      const last = Math.min(first + rowsPerBand - 1, patch.segments);
      for (let row = first; row <= last; row += 1) {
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

/** Pick the nearest ground triangle of the patches submitted for this camera. */
export const pickSurface = (
  camera: SceneCamera,
  patches: Iterable<SurfacePatch>,
  cssX: number,
  cssY: number,
  clipping?: SurfaceClipLayout,
): SurfaceHit | undefined => {
  if (!containsScenePixel(camera, cssX, cssY)) return undefined;
  const ray = rayThroughCssPixel(camera, cssX, cssY);
  return pickSurfaceRay(
    ray,
    patches,
    rayNearDepth(camera, ray),
    undefined,
    clipping,
  );
};

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Vertical clearance uses the visible, exaggerated surface at the query's lon/lat. */
export const surfaceHeightAt = (
  frame: SceneFrame,
  point: Vec3,
  patches: readonly SurfacePatch[],
  clipping?: SurfaceClipLayout,
): number | undefined => {
  const up = sceneUp(frame, point);
  const direction: Vec3 = [-up[0], -up[1], -up[2]];
  const along = dot(point, up);
  let above = 0;
  for (const {
    surfaceBounds: { center, axes, halfExtents },
  } of patches) {
    const support =
      dot(center, up) -
      along +
      Math.abs(dot(axes[0], up)) * halfExtents[0] +
      Math.abs(dot(axes[1], up)) * halfExtents[1] +
      Math.abs(dot(axes[2], up)) * halfExtents[2];
    above = Math.max(above, support);
  }
  const offset = above + 1;
  const origin: Vec3 = [
    point[0] + offset * up[0],
    point[1] + offset * up[1],
    point[2] + offset * up[2],
  ];
  const limit = WGS84_B + sceneToGeodetic(frame, point).height + offset;
  const hit = pickSurfaceRay(
    { origin, direction },
    patches,
    0,
    limit,
    clipping,
  );
  return hit && sceneToGeodetic(frame, hit.drawnPoint).height;
};

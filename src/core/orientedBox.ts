import type { Vec3 } from "./geometry";
import type { Plane } from "./sceneCamera";

/** A box with an orthonormal basis and half extents along it. */
export type OrientedBox = {
  readonly center: Vec3;
  readonly axes: readonly [Vec3, Vec3, Vec3];
  readonly halfExtents: Vec3;
};

const dot = (a: Vec3, b: Vec3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * The tightest box along `axes` around packed xyz points. The drawn triangles
 * are convex combinations of their vertices, so a box of the vertices bounds
 * the drawn surface exactly.
 */
export const orientedBoxOfPoints = (
  points: ArrayLike<number>,
  axes: readonly [Vec3, Vec3, Vec3],
): OrientedBox => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 3) {
    const p: Vec3 = [points[i]!, points[i + 1]!, points[i + 2]!];
    for (let a = 0; a < 3; a += 1) {
      const t = dot(p, axes[a]!);
      if (t < min[a]!) min[a] = t;
      if (t > max[a]!) max[a] = t;
    }
  }
  if (!(min[0]! <= max[0]!)) throw new RangeError("no points to bound");
  const mid = [0, 1, 2].map((a) => (min[a]! + max[a]!) / 2);
  const center: Vec3 = [0, 1, 2].map(
    (c) =>
      axes[0][c]! * mid[0]! + axes[1][c]! * mid[1]! + axes[2][c]! * mid[2]!,
  ) as unknown as Vec3;
  return {
    center,
    axes,
    halfExtents: [0, 1, 2].map(
      (a) => (max[a]! - min[a]!) / 2,
    ) as unknown as Vec3,
  };
};

export const boxOutsidePlane = (box: OrientedBox, plane: Plane): boolean => {
  const radius =
    box.halfExtents[0] * Math.abs(dot(plane.normal, box.axes[0])) +
    box.halfExtents[1] * Math.abs(dot(plane.normal, box.axes[1])) +
    box.halfExtents[2] * Math.abs(dot(plane.normal, box.axes[2]));
  return dot(plane.normal, box.center) + plane.d < -radius;
};

export const boxIntersectsPlanes = (
  box: OrientedBox,
  planes: readonly Plane[],
): boolean => !planes.some((plane) => boxOutsidePlane(box, plane));

export const distanceToBox = (box: OrientedBox, p: Vec3): number => {
  const d: Vec3 = [
    p[0] - box.center[0],
    p[1] - box.center[1],
    p[2] - box.center[2],
  ];
  let squared = 0;
  for (let a = 0; a < 3; a += 1) {
    const outside = Math.abs(dot(d, box.axes[a]!)) - box.halfExtents[a]!;
    if (outside > 0) squared += outside * outside;
  }
  return Math.sqrt(squared);
};

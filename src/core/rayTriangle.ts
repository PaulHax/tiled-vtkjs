import type { Vec3 } from "./geometry";

const TRIANGLE_EPSILON = 1e-10;

const subtract = (left: Vec3, right: Vec3): Vec3 => [
  left[0] - right[0],
  left[1] - right[1],
  left[2] - right[2],
];

const cross = (left: Vec3, right: Vec3): Vec3 => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

const dot = (left: Vec3, right: Vec3): number =>
  left[0] * right[0] + left[1] * right[1] + left[2] * right[2];

/**
 * Möller–Trumbore hit, keeping the barycentric coordinates.
 *
 * `u`/`v` are what let the caller rebuild the intersection in a frame other
 * than the one the ray was cast in: the same (u, v) name the same point on the
 * same triangle under any placement, so a hit found against drawn geometry can
 * be re-expressed in scene space without inverting a matrix.
 */
export const triangleHit = (
  rayOrigin: Vec3,
  rayDirection: Vec3,
  a: Vec3,
  b: Vec3,
  c: Vec3,
): { depth: number; u: number; v: number } | null => {
  const edge1 = subtract(b, a);
  const edge2 = subtract(c, a);
  const p = cross(rayDirection, edge2);
  const determinant = dot(edge1, p);
  if (
    !Number.isFinite(determinant) ||
    Math.abs(determinant) <= TRIANGLE_EPSILON
  )
    return null;
  const inverse = 1 / determinant;
  const t = subtract(rayOrigin, a);
  const u = dot(t, p) * inverse;
  if (!(u >= 0 && u <= 1)) return null;
  const q = cross(t, edge1);
  const v = dot(rayDirection, q) * inverse;
  if (!(v >= 0 && u + v <= 1)) return null;
  const depth = dot(edge2, q) * inverse;
  return Number.isFinite(depth) && depth > TRIANGLE_EPSILON
    ? { depth, u, v }
    : null;
};

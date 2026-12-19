import type { Vec3 } from "./geometry";
import { cross, dot, subtract } from "./vec3";

const TRIANGLE_EPSILON = 1e-10;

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
  cullBackfaces = false,
): { depth: number; u: number; v: number } | null => {
  const edge1 = subtract(b, a);
  const edge2 = subtract(c, a);
  const p = cross(rayDirection, edge2);
  const determinant = dot(edge1, p);
  if (
    !Number.isFinite(determinant) ||
    (cullBackfaces ? determinant : Math.abs(determinant)) <= TRIANGLE_EPSILON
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

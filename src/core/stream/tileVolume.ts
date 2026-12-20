/**
 * World-space bounding volumes stored in flat typed arrays so per-frame
 * culling and distance evaluation allocate nothing.
 */

import type { Plane } from "../sceneCamera";

/**
 * Layout of `TileVolume.data`:
 * 0..2 centre, 3..11 world half axes (three columns), 12..14 world AABB half
 * extents, 15 face count, 16.. up to three (normal xyz, radius) face slabs.
 */
const AXES = 3;
const EXTENT = 12;
const FACE_COUNT = 15;
const FACES = 16;
export const TILE_VOLUME_FLOATS = FACES + 3 * 4;

export type TileVolume = {
  readonly data: Float64Array;
  readonly sphere: boolean;
  /** Centre as a tuple for APIs that take a point. */
  readonly center: readonly [number, number, number];
};

/** An oriented box (or a sphere's enclosing box) in a local frame. */
type LocalBounds = {
  readonly center: readonly [number, number, number];
  /** Three column vectors (x, y, z half axes), flattened. */
  readonly halfAxes: readonly number[];
};

/**
 * Places a local box with a column-major affine `matrix`. A sphere keeps its
 * rotation-invariant extent: pass its radius as uniform half axes.
 */
export const createTileVolume = (
  box: LocalBounds,
  matrix: ArrayLike<number>,
  sphere = false,
): TileVolume => {
  const m = matrix;
  const data = new Float64Array(TILE_VOLUME_FLOATS);
  const [cx, cy, cz] = box.center;
  data[0] = m[0]! * cx + m[4]! * cy + m[8]! * cz + m[12]!;
  data[1] = m[1]! * cx + m[5]! * cy + m[9]! * cz + m[13]!;
  data[2] = m[2]! * cx + m[6]! * cy + m[10]! * cz + m[14]!;
  const h = box.halfAxes;
  for (let axis = 0; axis < 3; axis += 1) {
    const x = h[axis * 3]!,
      y = h[axis * 3 + 1]!,
      z = h[axis * 3 + 2]!;
    const o = AXES + axis * 3;
    data[o] = m[0]! * x + m[4]! * y + m[8]! * z;
    data[o + 1] = m[1]! * x + m[5]! * y + m[9]! * z;
    data[o + 2] = m[2]! * x + m[6]! * y + m[10]! * z;
  }
  for (let i = 0; i < 3; i += 1) {
    const a = data[AXES + i]!,
      b = data[AXES + 3 + i]!,
      c = data[AXES + 6 + i]!;
    data[EXTENT + i] = sphere
      ? Math.hypot(a, b, c)
      : Math.abs(a) + Math.abs(b) + Math.abs(c);
  }
  let faces = 0;
  for (let i = 0; !sphere && i < 3; i += 1) {
    const a = AXES + ((i + 1) % 3) * 3;
    const b = AXES + ((i + 2) % 3) * 3;
    const x = data[a + 1]! * data[b + 2]! - data[a + 2]! * data[b + 1]!;
    const y = data[a + 2]! * data[b]! - data[a]! * data[b + 2]!;
    const z = data[a]! * data[b + 1]! - data[a + 1]! * data[b]!;
    // Axis-aligned faces are already bounded by the world AABB.
    if (Number(x !== 0) + Number(y !== 0) + Number(z !== 0) < 2) continue;
    const length = Math.hypot(x, y, z);
    if (!Number.isFinite(length) || length === 0) continue;
    const nx = x / length,
      ny = y / length,
      nz = z / length;
    let radius = 0;
    for (let axis = 0; axis < 3; axis += 1) {
      const o = AXES + axis * 3;
      radius += Math.abs(nx * data[o]! + ny * data[o + 1]! + nz * data[o + 2]!);
    }
    const f = FACES + faces * 4;
    data[f] = nx;
    data[f + 1] = ny;
    data[f + 2] = nz;
    data[f + 3] = radius;
    faces += 1;
  }
  data[FACE_COUNT] = faces;
  return { data, sphere, center: [data[0]!, data[1]!, data[2]!] };
};

const projectionRadius = (
  volume: TileVolume,
  nx: number,
  ny: number,
  nz: number,
): number => {
  const d = volume.data;
  const x = nx * d[AXES]! + ny * d[AXES + 1]! + nz * d[AXES + 2]!;
  const y = nx * d[AXES + 3]! + ny * d[AXES + 4]! + nz * d[AXES + 5]!;
  const z = nx * d[AXES + 6]! + ny * d[AXES + 7]! + nz * d[AXES + 8]!;
  return volume.sphere
    ? Math.sqrt(x * x + y * y + z * z)
    : Math.abs(x) + Math.abs(y) + Math.abs(z);
};

export const volumeInFrustum = (
  volume: TileVolume,
  planes: readonly Plane[],
  radiusScale = 1,
): boolean => {
  const d = volume.data;
  for (let i = 0; i < planes.length; i += 1) {
    const { normal, d: offset } = planes[i]!;
    const nx = normal[0],
      ny = normal[1],
      nz = normal[2];
    const radius = projectionRadius(volume, nx, ny, nz);
    if (
      nx * d[0]! + ny * d[1]! + nz * d[2]! + offset + radius * radiusScale <
      0
    )
      return false;
  }
  return true;
};

/** Lower bound on the distance from `point` to the volume. */
export const volumeDistance = (
  volume: TileVolume,
  point: readonly [number, number, number],
): number => {
  const d = volume.data;
  const x = point[0] - d[0]!,
    y = point[1] - d[1]!,
    z = point[2] - d[2]!;
  // Math.hypot boxes its arguments; this runs once per node per pass.
  const ex = Math.max(Math.abs(x) - d[EXTENT]!, 0),
    ey = Math.max(Math.abs(y) - d[EXTENT + 1]!, 0),
    ez = Math.max(Math.abs(z) - d[EXTENT + 2]!, 0);
  let distance = Math.sqrt(ex * ex + ey * ey + ez * ez);
  const faces = d[FACE_COUNT]!;
  for (let i = 0; i < faces; i += 1) {
    const f = FACES + i * 4;
    distance = Math.max(
      distance,
      Math.abs(x * d[f]! + y * d[f + 1]! + z * d[f + 2]!) - d[f + 3]!,
    );
  }
  return distance;
};

/** World-space corners of a box volume, written as 24 numbers into `out`. */
export const volumeCorners = (
  volume: TileVolume,
  out: Float64Array,
): Float64Array => {
  const d = volume.data;
  for (let i = 0; i < 8; i += 1) {
    const sx = i & 1 ? 1 : -1,
      sy = i & 2 ? 1 : -1,
      sz = i & 4 ? 1 : -1;
    for (let c = 0; c < 3; c += 1)
      out[i * 3 + c] =
        d[c]! +
        sx * d[AXES + c]! +
        sy * d[AXES + 3 + c]! +
        sz * d[AXES + 6 + c]!;
  }
  return out;
};

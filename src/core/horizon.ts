import { WGS84_A, WGS84_B } from "./ellipsoid";
import type { Vec3 } from "./geometry";
import type { OrientedBox } from "./orientedBox";
import { sceneToEcef, type SceneFrame } from "./sceneFrame";
import { dot } from "./vec3";

/**
 * Horizon culling against the WGS84 ellipsoid, after CesiumJS's
 * `EllipsoidalOccluder`. Everything happens in scaled space, where the
 * ellipsoid (shrunk by any negative minimum height, so bathymetry is not
 * culled) becomes the unit sphere. A node is summarized by one occludee point:
 * if that point is behind the horizon, every vertex used to build it is too.
 */
export type Occludee = {
  /** In the scaled space of an ellipsoid shrunk by `minimumHeight`. */
  readonly point: Vec3;
  readonly minimumHeight: number;
};

const radii = (minimumHeight: number): Vec3 => {
  const shrink = Math.min(0, minimumHeight);
  return [WGS84_A + shrink, WGS84_A + shrink, WGS84_B + shrink];
};

const toScaled = (p: Vec3, r: Vec3): Vec3 => [
  p[0] / r[0],
  p[1] / r[1],
  p[2] / r[2],
];

/** The ECEF point must lie on or above the occluding ellipsoid. */
export const pointOccludee = (
  pointEcef: Vec3,
  minimumHeight: number,
): Occludee => ({
  point: toScaled(pointEcef, radii(minimumHeight)),
  minimumHeight,
});

/**
 * Builds an occludee from packed ECEF positions. `direction` is any ECEF
 * direction toward the node, typically its center. Returns undefined when no
 * point along that direction can stand for every position, in which case the
 * node is never horizon culled.
 */
export const occludeeFromPositions = (
  positionsEcef: ArrayLike<number>,
  direction: Vec3,
  minimumHeight: number,
): Occludee | undefined => {
  const r = radii(minimumHeight);
  if (!(r[2] > 0)) return undefined;
  const scaledDirection = toScaled(direction, r);
  const length = Math.hypot(...scaledDirection);
  if (!(length > 0)) return undefined;
  const d: Vec3 = [
    scaledDirection[0] / length,
    scaledDirection[1] / length,
    scaledDirection[2] / length,
  ];
  let magnitude = 0;
  for (let i = 0; i < positionsEcef.length; i += 3) {
    const p = toScaled(
      [positionsEcef[i]!, positionsEcef[i + 1]!, positionsEcef[i + 2]!],
      r,
    );
    const pLength = Math.hypot(...p);
    const u: Vec3 = [p[0] / pLength, p[1] / pLength, p[2] / pLength];
    const m = Math.max(1, pLength);
    const cosAlpha = dot(u, d);
    const sinAlpha = Math.hypot(
      u[1] * d[2] - u[2] * d[1],
      u[2] * d[0] - u[0] * d[2],
      u[0] * d[1] - u[1] * d[0],
    );
    const cosBeta = 1 / m;
    const sinBeta = Math.sqrt(m * m - 1) * cosBeta;
    const candidate = 1 / (cosAlpha * cosBeta - sinAlpha * sinBeta);
    if (!(candidate > 0)) return undefined;
    magnitude = Math.max(magnitude, candidate);
  }
  if (!Number.isFinite(magnitude) || magnitude <= 0) return undefined;
  return {
    point: [d[0] * magnitude, d[1] * magnitude, d[2] * magnitude],
    minimumHeight,
  };
};

/** Build a conservative occludee around an oriented scene-space box. */
export const boxOccludee = (
  frame: SceneFrame,
  box: OrientedBox,
  minimumHeight: number,
) => {
  const corners: number[] = [];
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      for (const z of [-1, 1]) {
        const corner = box.center.map(
          (p, i) =>
            p +
            box.axes[0][i]! * box.halfExtents[0] * x +
            box.axes[1][i]! * box.halfExtents[1] * y +
            box.axes[2][i]! * box.halfExtents[2] * z,
        ) as unknown as Vec3;
        corners.push(...sceneToEcef(frame, corner));
      }
    }
  }
  return occludeeFromPositions(
    corners,
    sceneToEcef(frame, box.center),
    minimumHeight,
  );
};

/**
 * True when the occludee is hidden behind the ellipsoid as seen from
 * `cameraEcef`. A camera inside the shrunk ellipsoid culls nothing.
 */
export const isBelowHorizon = (
  cameraEcef: Vec3,
  occludee: Occludee,
): boolean => {
  const camera = toScaled(cameraEcef, radii(occludee.minimumHeight));
  const vhSquared = dot(camera, camera) - 1;
  if (vhSquared < 0) return false;
  const vt: Vec3 = [
    occludee.point[0] - camera[0],
    occludee.point[1] - camera[1],
    occludee.point[2] - camera[2],
  ];
  const vtDotVc = -dot(vt, camera);
  return vtDotVc > vhSquared && (vtDotVc * vtDotVc) / dot(vt, vt) > vhSquared;
};

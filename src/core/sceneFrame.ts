import {
  ecefToGeodetic,
  enuBasis,
  geodeticNormal,
  geodeticToEcef,
  type EnuBasis,
  type Geodetic,
} from "./ellipsoid";
import type { Vec3 } from "./geometry";

/**
 * The scene frame: east, north, up at an origin on the WGS84 ellipsoid, in
 * meters. It is a rigid transform of ECEF, so geometry anywhere on the planet
 * keeps its true shape; a local site only looks flat because it is small.
 */
export type SceneFrame = EnuBasis & {
  readonly origin: Geodetic;
  readonly originEcef: Vec3;
};

export const createSceneFrame = (origin: Geodetic): SceneFrame => ({
  ...enuBasis(origin.longitude, origin.latitude),
  origin,
  originEcef: geodeticToEcef(origin),
});

const dot = (a: Vec3, b: Vec3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const ecefDirectionToScene = (frame: SceneFrame, d: Vec3): Vec3 => [
  dot(frame.east, d),
  dot(frame.north, d),
  dot(frame.up, d),
];

export const sceneDirectionToEcef = (
  { east, north, up }: SceneFrame,
  [x, y, z]: Vec3,
): Vec3 => [
  east[0] * x + north[0] * y + up[0] * z,
  east[1] * x + north[1] * y + up[1] * z,
  east[2] * x + north[2] * y + up[2] * z,
];

export const ecefToScene = (frame: SceneFrame, p: Vec3): Vec3 =>
  ecefDirectionToScene(frame, [
    p[0] - frame.originEcef[0],
    p[1] - frame.originEcef[1],
    p[2] - frame.originEcef[2],
  ]);

export const sceneToEcef = (frame: SceneFrame, p: Vec3): Vec3 => {
  const d = sceneDirectionToEcef(frame, p);
  return [
    d[0] + frame.originEcef[0],
    d[1] + frame.originEcef[1],
    d[2] + frame.originEcef[2],
  ];
};

export const geodeticToScene = (frame: SceneFrame, g: Geodetic): Vec3 =>
  ecefToScene(frame, geodeticToEcef(g));

export const sceneToGeodetic = (frame: SceneFrame, p: Vec3): Geodetic =>
  ecefToGeodetic(sceneToEcef(frame, p));

/** Geodetic up at the ground point below `p`, in scene coordinates. */
export const sceneUp = (frame: SceneFrame, p: Vec3): Vec3 => {
  const { longitude, latitude } = sceneToGeodetic(frame, p);
  return ecefDirectionToScene(frame, geodeticNormal(longitude, latitude));
};

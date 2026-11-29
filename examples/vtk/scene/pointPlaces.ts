import type { Vec3 } from "../../../src/core/geometry";
import { invert, multiply, type Mat16 } from "../../../src/core/mat4";
import { createEcefToEnuTransform } from "../../../src/tiles3d/rtc";
import { HOSTED_POINT_URLS } from "./sceneCatalog";

type PointPlacement = {
  readonly gridOrigin: readonly [number, number];
  /** Longitude, latitude, and ellipsoidal height of the vertical datum's zero. */
  readonly origin: Vec3;
  /** Easting-axis angle from true east, radians, and meters per grid unit. */
  readonly angle: number;
  readonly scale: number;
  readonly ground: number;
  readonly region: "luxembourg" | "united-states";
};

// Local projected-grid derivatives at the file centers, from EPSG:2169 and
// EPSG:2992. The vertical offsets are EGM96 samples at the same positions.
const city: PointPlacement = {
  gridOrigin: [54750, 98250],
  origin: [5.81726784, 49.81813822, 47.84],
  angle: 0.00466447,
  scale: 0.99998518,
  ground: 383,
  region: "luxembourg",
};

const autzen: PointPlacement = {
  gridOrigin: [637291, 851210],
  origin: [-123.06874946, 44.05625002, -22.39],
  angle: 0.03128619,
  scale: 0.30487049,
  ground: 405,
  region: "united-states",
};

const village: PointPlacement = {
  gridOrigin: [100067, 82423],
  origin: [6.44614945, 49.67603341, 48.17],
  angle: -0.00371345,
  scale: 0.999988,
  ground: 130,
  region: "luxembourg",
};

export const LUXEMBOURG_CITY = city;
export const AUTZEN = autzen;
const placementByUrl = new Map<string, PointPlacement>([
  [HOSTED_POINT_URLS.city, city],
  [HOSTED_POINT_URLS.autzen, autzen],
  [HOSTED_POINT_URLS.village, village],
]);
export const hostedPointPlaces = [...placementByUrl.values()];
export const hostedPointPlacement = (url: string | Blob) =>
  typeof url === "string" ? placementByUrl.get(url) : undefined;

export const projectedPointsToScene = (
  placement: PointPlacement,
  ecefToScene: Mat16,
): number[] => {
  const [x, y] = placement.gridOrigin;
  const a = Math.cos(placement.angle) * placement.scale;
  const b = Math.sin(placement.angle) * placement.scale;
  // prettier-ignore
  const toEnu = [
    a, b, 0, 0,
    -b, a, 0, 0,
    0, 0, placement.scale, 0,
    -a * x + b * y, -b * x - a * y, 0, 1,
  ];
  const toEcef = invert(createEcefToEnuTransform(...placement.origin))!;
  return multiply(multiply(ecefToScene, toEcef), toEnu);
};

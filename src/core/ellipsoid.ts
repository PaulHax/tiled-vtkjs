import type { Vec3 } from "./geometry";

/** WGS84 semi-major axis in meters. */
export const WGS84_A = 6378137;
/** WGS84 flattening. */
const FLATTENING = 1 / 298.257223563;
/** WGS84 semi-minor axis in meters. */
export const WGS84_B = WGS84_A * (1 - FLATTENING);
/** Squared first eccentricity of the WGS84 ellipsoid. */
export const WGS84_E2 = FLATTENING * (2 - FLATTENING);

/** Longitude and latitude in radians, height in meters above the WGS84 ellipsoid. */
export type Geodetic = {
  readonly longitude: number;
  readonly latitude: number;
  readonly height: number;
};

const DEGREE = Math.PI / 180;

export const geodeticFromDegrees = (
  longitudeDegrees: number,
  latitudeDegrees: number,
  height = 0,
): Geodetic => {
  if (
    ![longitudeDegrees, latitudeDegrees, height].every(Number.isFinite) ||
    Math.abs(latitudeDegrees) > 90
  ) {
    throw new RangeError("geodetic coordinates must be finite and in range");
  }
  return {
    longitude: longitudeDegrees * DEGREE,
    latitude: latitudeDegrees * DEGREE,
    height,
  };
};

/** Unit ellipsoid normal (geodetic up) in ECEF. */
export const geodeticNormal = (longitude: number, latitude: number): Vec3 => {
  const cosLatitude = Math.cos(latitude);
  return [
    cosLatitude * Math.cos(longitude),
    cosLatitude * Math.sin(longitude),
    Math.sin(latitude),
  ];
};

const curvatureDenominator = (sinLatitude: number) =>
  Math.sqrt(1 - WGS84_E2 * sinLatitude * sinLatitude);

/** East-west radius of curvature in meters. Latitude is in radians. */
export const primeVerticalRadius = (latitude: number): number =>
  WGS84_A / curvatureDenominator(Math.sin(latitude));

export const geodeticToEcef = ({
  longitude,
  latitude,
  height,
}: Geodetic): Vec3 => {
  const sinLatitude = Math.sin(latitude);
  const cosLatitude = Math.cos(latitude);
  const primeVertical = WGS84_A / curvatureDenominator(sinLatitude);
  const horizontalRadius = (primeVertical + height) * cosLatitude;
  return [
    horizontalRadius * Math.cos(longitude),
    horizontalRadius * Math.sin(longitude),
    (primeVertical * (1 - WGS84_E2) + height) * sinLatitude,
  ];
};

/**
 * Iterates on latitude with the height form `p cos(lat) + z sin(lat) - a
 * sqrt(1 - e2 sin^2(lat))`, which stays well conditioned at the poles where
 * `p / cos(lat) - N` does not.
 */
export const ecefToGeodetic = ([x, y, z]: Vec3): Geodetic => {
  const p = Math.hypot(x, y);
  const longitude = p === 0 ? 0 : Math.atan2(y, x);
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  let height = 0;
  for (let iteration = 0; iteration < 10; iteration += 1) {
    const sinLatitude = Math.sin(lat);
    const root = curvatureDenominator(sinLatitude);
    const primeVertical = WGS84_A / root;
    height = p * Math.cos(lat) + z * sinLatitude - WGS84_A * root;
    const next = Math.atan2(
      z,
      p * (1 - (WGS84_E2 * primeVertical) / (primeVertical + height)),
    );
    const settled = Math.abs(next - lat) < 1e-15;
    lat = next;
    if (settled) break;
  }
  return { longitude, latitude: lat, height };
};

export type EnuBasis = {
  readonly east: Vec3;
  readonly north: Vec3;
  readonly up: Vec3;
};

export const enuBasis = (longitude: number, latitude: number): EnuBasis => {
  const sinLongitude = Math.sin(longitude);
  const cosLongitude = Math.cos(longitude);
  const sinLatitude = Math.sin(latitude);
  const cosLatitude = Math.cos(latitude);
  return {
    east: [-sinLongitude, cosLongitude, 0],
    north: [
      -sinLatitude * cosLongitude,
      -sinLatitude * sinLongitude,
      cosLatitude,
    ],
    up: [cosLatitude * cosLongitude, cosLatitude * sinLongitude, sinLatitude],
  };
};

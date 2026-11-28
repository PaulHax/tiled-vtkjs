import type { Vec3 } from "./geometry";

/** WGS84 semi-major axis in meters. */
export const WGS84_A = 6378137;
/** WGS84 flattening. */
export const WGS84_F = 1 / 298.257223563;
/** WGS84 semi-minor axis in meters. */
export const WGS84_B = WGS84_A * (1 - WGS84_F);
const E2 = WGS84_F * (2 - WGS84_F);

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

export const geodeticToEcef = ({
  longitude,
  latitude,
  height,
}: Geodetic): Vec3 => {
  const sinLatitude = Math.sin(latitude);
  const cosLatitude = Math.cos(latitude);
  const primeVertical = WGS84_A / Math.sqrt(1 - E2 * sinLatitude * sinLatitude);
  return [
    (primeVertical + height) * cosLatitude * Math.cos(longitude),
    (primeVertical + height) * cosLatitude * Math.sin(longitude),
    (primeVertical * (1 - E2) + height) * sinLatitude,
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
  let latitude = Math.atan2(z, p * (1 - E2));
  let height = 0;
  for (let iteration = 0; iteration < 10; iteration += 1) {
    const sinLatitude = Math.sin(latitude);
    const primeVertical =
      WGS84_A / Math.sqrt(1 - E2 * sinLatitude * sinLatitude);
    height =
      p * Math.cos(latitude) +
      z * sinLatitude -
      WGS84_A * Math.sqrt(1 - E2 * sinLatitude * sinLatitude);
    const next = Math.atan2(
      z,
      p * (1 - (E2 * primeVertical) / (primeVertical + height)),
    );
    const settled = Math.abs(next - latitude) < 1e-15;
    latitude = next;
    if (settled) break;
  }
  return { longitude, latitude, height };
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

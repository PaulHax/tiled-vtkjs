import { WGS84_A, WGS84_B } from "../core/ellipsoid";
import type { TilesetBox } from "./tilesetSource";

type Interval = readonly [lower: number, upper: number];

const multiply = ([a, b]: Interval, [c, d]: Interval): Interval => {
  const values = [a * c, a * d, b * c, b * d];
  return [Math.min(...values), Math.max(...values)];
};

const sineBounds = (lower: number, upper: number): Interval => {
  const contains = (phase: number) =>
    Math.ceil((lower - phase) / (2 * Math.PI)) <=
    Math.floor((upper - phase) / (2 * Math.PI));
  const a = Math.sin(lower);
  const b = Math.sin(upper);
  return [
    contains(-Math.PI / 2) ? -1 : Math.min(a, b),
    contains(Math.PI / 2) ? 1 : Math.max(a, b),
  ];
};

const eccentricitySquared = 1 - (WGS84_B / WGS84_A) ** 2;
const primeVertical = (latitude: number) =>
  WGS84_A / Math.sqrt(1 - eccentricitySquared * Math.sin(latitude) ** 2);

/** Conservative EPSG:4978 bounds for a curved, possibly date-line-spanning region. */
export const regionBounds = ([west, south, east, north, low, high]: readonly [
  number,
  number,
  number,
  number,
  number,
  number,
]): TilesetBox => {
  const end = east < west ? east + 2 * Math.PI : east;
  const sinLon = sineBounds(west, end);
  const cosLon = sineBounds(west + Math.PI / 2, end + Math.PI / 2);
  const sinLat = [Math.sin(south), Math.sin(north)] as const;
  const nearEquator =
    south <= 0 && north >= 0 ? 0 : Math.min(Math.abs(south), Math.abs(north));
  const farEquator = Math.max(Math.abs(south), Math.abs(north));
  const cosLat = [Math.cos(farEquator), Math.cos(nearEquator)] as const;
  const nMin = primeVertical(nearEquator);
  const nMax = primeVertical(farEquator);
  const radial = multiply([nMin + low, nMax + high], cosLat);
  const polar = 1 - eccentricitySquared;
  const xyz = [
    multiply(radial, cosLon),
    multiply(radial, sinLon),
    multiply([polar * nMin + low, polar * nMax + high], sinLat),
  ] as const;
  const center = ([a, b]: Interval) => a / 2 + b / 2;
  // Leave room for the trigonometric evaluations and geocentric conversion.
  const radius = ([a, b]: Interval) => b / 2 - a / 2 + 1e-8;

  return Object.freeze({
    center: Object.freeze([
      center(xyz[0]),
      center(xyz[1]),
      center(xyz[2]),
    ] as const),
    halfAxes: Object.freeze([
      radius(xyz[0]),
      0,
      0,
      0,
      radius(xyz[1]),
      0,
      0,
      0,
      radius(xyz[2]),
    ] as const),
  });
};

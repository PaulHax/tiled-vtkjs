import type { Vec3 } from "./geometry";

export const dot = (first: Vec3, second: Vec3): number =>
  first[0] * second[0] + first[1] * second[1] + first[2] * second[2];

export const cross = (first: Vec3, second: Vec3): Vec3 => [
  first[1] * second[2] - first[2] * second[1],
  first[2] * second[0] - first[0] * second[2],
  first[0] * second[1] - first[1] * second[0],
];

export const add = (first: Vec3, second: Vec3): Vec3 => [
  first[0] + second[0],
  first[1] + second[1],
  first[2] + second[2],
];

export const subtract = (first: Vec3, second: Vec3): Vec3 => [
  first[0] - second[0],
  first[1] - second[1],
  first[2] - second[2],
];

export const scale = (vector: Vec3, factor: number): Vec3 => [
  vector[0] * factor,
  vector[1] * factor,
  vector[2] * factor,
];

export const length = (vector: Vec3): number =>
  Math.hypot(vector[0], vector[1], vector[2]);

/** The zero vector has no direction and yields three NaNs. */
export const normalize = (vector: Vec3): Vec3 =>
  scale(vector, 1 / length(vector));

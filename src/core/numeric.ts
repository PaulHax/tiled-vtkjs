/**
 * One numeric policy for every public boundary in this package:
 *
 * - invalid construction options throw an error that names the option
 *   and its value.
 * - live setters and reported measurements carry wire input. An invalid value
 *   is ignored and leaves state exactly as it was.
 *
 * Either way nothing non-finite reaches a budget, a `Math.min`, a selection
 * comparison, or a statistic: one NaN silently empties a cloud, and every
 * comparison downstream of it answers false forever.
 */

export const finitePositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** Construction guard for continuous quantities (milliseconds, pixels). */
export const finiteAtLeast = (
  name: string,
  value: number,
  min: number,
): number => {
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`${name} must be a finite number >= ${min}, got ${value}`);
  }
  return value;
};

export const integerAtLeast = (
  name: string,
  value: number,
  minimum: number,
): number => {
  if (!Number.isInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be an integer >= ${minimum}`);
  }
  return value;
};

/** Construction guard for quantities a zero would make meaningless. */
export const finiteAbove = (
  name: string,
  value: number,
  min: number,
): number => {
  if (!Number.isFinite(value) || value <= min) {
    throw new Error(`${name} must be a finite number > ${min}, got ${value}`);
  }
  return value;
};

/**
 * Nearest-rank percentile of `values` (0..1). Does not mutate the input.
 * `percentile(xs, 0.9)` of ten values returns the 9th-smallest.
 */
export const percentile = (values: readonly number[], p: number): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = Math.min(Math.max(p, 0), 1);
  const rank = Math.ceil(clampedP * sorted.length);
  const index = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[index]!;
};

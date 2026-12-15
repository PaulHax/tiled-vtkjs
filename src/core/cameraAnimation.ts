/**
 * Time-based input easing for scene navigation: eased wheel zoom and
 * pan/orbit inertia. Pure functions of timestamps on one clock, so the frame
 * loop that samples them and the events that drive them share one timeline.
 */

/** Cubic ease-out; slope 3 at the start, 0 at the end. */
const cubicEaseOut = (t: number): number => {
  const clamped = Math.min(1, Math.max(0, t));
  return 1 - (1 - clamped) ** 3;
};

export type EasedValue = {
  readonly from: number;
  readonly to: number;
  readonly startedAt: number;
  readonly durationMs: number;
};

export const easedValueAt = (ease: EasedValue, now: number): number =>
  ease.durationMs <= 0
    ? ease.to
    : ease.from +
      (ease.to - ease.from) *
        cubicEaseOut((now - ease.startedAt) / ease.durationMs);

export const easeActive = (ease: EasedValue, now: number): boolean =>
  now < ease.startedAt + ease.durationMs;

export type PointerSample = {
  readonly t: number;
  readonly x: number;
  readonly y: number;
};

type InertiaSettings = Readonly<{
  /** Pointer history used for the release velocity. */
  windowMs?: number;
  /** Speed cap in CSS pixels per second. */
  maxSpeed?: number;
  /** Deceleration in CSS pixels per second squared. */
  deceleration?: number;
  /** Below this release speed, in CSS pixels per second, no glide starts. */
  minSpeed?: number;
  dragDistance?: number;
}>;

/** Defaults follow MapLibre's pan inertia. */
const DEFAULT_INERTIA = {
  windowMs: 160,
  maxSpeed: 1400,
  deceleration: 2500 * 0.3,
  minSpeed: 50,
} as const;

export type Inertia = {
  readonly x: number;
  readonly y: number;
  /** Total glide offset in CSS pixels. */
  readonly dx: number;
  readonly dy: number;
  readonly startedAt: number;
  readonly durationMs: number;
};

/**
 * The glide that continues a drag released at `now`, or null when the
 * pointer was still at release. Only samples inside the window count, and a
 * pause before release therefore yields no glide.
 */
export const inertiaFromSamples = (
  samples: readonly PointerSample[],
  now: number,
  options: InertiaSettings = {},
): Inertia | null => {
  const { windowMs, maxSpeed, deceleration, minSpeed } = {
    ...DEFAULT_INERTIA,
    ...options,
  };
  const recent = samples.filter((sample) => now - sample.t <= windowMs);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || last.t - first.t < 16) return null;
  const dx = last.x - first.x;
  const dy = last.y - first.y;
  const dragDistance = options.dragDistance ?? Math.hypot(dx, dy);
  if (dragDistance < 8) return null;
  const seconds = (last.t - first.t) / 1000;
  let vx = dx / seconds;
  let vy = dy / seconds;
  const speed = Math.hypot(vx, vy);
  if (speed < minSpeed) return null;
  if (speed > maxSpeed) {
    vx *= maxSpeed / speed;
    vy *= maxSpeed / speed;
  }
  const capped = Math.min(speed, maxSpeed);
  const durationSeconds = Math.min(
    capped / deceleration,
    (2 * 1.9 * dragDistance) / capped,
  );
  // Constant deceleration from the release velocity covers v * t / 2.
  return {
    x: last.x,
    y: last.y,
    dx: (vx * durationSeconds) / 2,
    dy: (vy * durationSeconds) / 2,
    startedAt: now,
    durationMs: durationSeconds * 1000,
  };
};

/**
 * Glide position under constant deceleration: the quadratic ease-out starts
 * at the release velocity and stops at `durationMs`.
 */
export const inertiaPointAt = (
  inertia: Inertia,
  now: number,
): readonly [number, number] => {
  const t = Math.min(
    1,
    Math.max(0, (now - inertia.startedAt) / inertia.durationMs),
  );
  const fraction = 1 - (1 - t) ** 2;
  return [inertia.x + inertia.dx * fraction, inertia.y + inertia.dy * fraction];
};

export const inertiaActive = (inertia: Inertia, now: number): boolean =>
  now < inertia.startedAt + inertia.durationMs;

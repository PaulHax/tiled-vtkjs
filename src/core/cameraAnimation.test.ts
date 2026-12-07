import { describe, expect, it } from "vitest";

import {
  easeActive,
  easedValueAt,
  inertiaActive,
  inertiaFromSamples,
  inertiaPointAt,
  retargetEase,
} from "./cameraAnimation";

const frames = (from: number, to: number, step = 16) =>
  Array.from(
    { length: Math.floor((to - from) / step) + 1 },
    (_, i) => from + i * step,
  );

describe("eased wheel zoom", () => {
  it("spreads one notch monotonically over several frames", () => {
    const ease = retargetEase(null, 1, 0, 200);
    const values = frames(0, 240).map((t) => easedValueAt(ease, t));
    expect(values[0]).toBe(0);
    expect(values.at(-1)).toBe(1);
    expect(values.filter((v) => v > 0 && v < 1).length).toBeGreaterThan(5);
    for (let i = 1; i < values.length; i++)
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    expect(easeActive(ease, 199)).toBe(true);
    expect(easeActive(ease, 200)).toBe(false);
  });

  it("continues from the current value when a second notch arrives", () => {
    const first = retargetEase(null, 1, 0, 200);
    const midway = easedValueAt(first, 50);
    const second = retargetEase(first, 2, 50, 200);
    expect(easedValueAt(second, 50)).toBeCloseTo(midway);
    const values = frames(50, 260).map((t) => easedValueAt(second, t));
    for (let i = 1; i < values.length; i++)
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    expect(values.at(-1)).toBe(2);
  });
});

describe("drag inertia", () => {
  const flick = [0, 16, 32, 48, 64].map((t) => ({ t, x: t * 0.5, y: 0 }));

  it("glides in the drag direction after release and stops", () => {
    const inertia = inertiaFromSamples(flick, 64)!;
    expect(inertia).not.toBeNull();
    expect(inertia.dx).toBeGreaterThan(0);
    expect(inertia.dy).toBe(0);
    const xs = frames(64, 64 + inertia.durationMs + 32).map(
      (t) => inertiaPointAt(inertia, t)[0],
    );
    expect(xs[0]).toBe(32);
    for (let i = 1; i < xs.length; i++)
      expect(xs[i]!).toBeGreaterThanOrEqual(xs[i - 1]!);
    expect(xs.at(-1)).toBeCloseTo(32 + inertia.dx);
    expect(inertiaActive(inertia, 64 + inertia.durationMs)).toBe(false);
  });

  it("starts at the release velocity", () => {
    const inertia = inertiaFromSamples(flick, 64)!;
    const [x1] = inertiaPointAt(inertia, 65);
    // 0.5 px/ms at release, so the first millisecond moves about half a pixel.
    expect(x1 - 32).toBeCloseTo(0.5, 1);
  });

  it("caps the release speed", () => {
    const fast = [0, 20].map((t) => ({ t, x: t * 20, y: 0 }));
    const inertia = inertiaFromSamples(fast, 20)!;
    const [x1] = inertiaPointAt(inertia, 21);
    expect(x1 - 400).toBeLessThanOrEqual(1.4 + 1e-6);
  });

  it("rejects a one-pixel twitch and caps travel relative to the drag", () => {
    expect(
      inertiaFromSamples(
        [
          { t: 0, x: 0, y: 0 },
          { t: 1, x: 1, y: 0 },
        ],
        1,
      ),
    ).toBeNull();
    const samples = [
      { t: 0, x: 0, y: 0 },
      { t: 16, x: 20, y: 0 },
    ];
    const glide = inertiaFromSamples(samples, 16)!;
    expect(glide.dx).toBeCloseTo(38);
  });

  it("does not glide after the pointer rested before release", () => {
    expect(inertiaFromSamples(flick, 64 + 400)).toBeNull();
    const still = [0, 16, 32].map((t) => ({ t, x: 5, y: 5 }));
    expect(inertiaFromSamples(still, 32)).toBeNull();
  });
});

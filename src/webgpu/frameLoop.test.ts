import { describe, expect, it } from "vitest";

import { createFrameLoop, type RenderTick } from "./frameLoop";
import type { FrameReport } from "./sceneHost";

const report = (uploadsPending = false): FrameReport => ({
  frame: 0,
  uploadsPending,
  residentBytes: 0,
  managedUploadBytes: 0,
  cpuPrepareMs: 0,
  cpuSubmitMs: 0,
  surfaceLayerMs: 0,
  uploadMs: 0,
  queueWaitMs: 0,
});

const harness = (
  options: { inFlight?: () => number; keepAlive?: () => boolean } = {},
) => {
  const callbacks: ((timestamp: number) => void)[] = [];
  const ticks: RenderTick[] = [];
  let now = 0;
  const loop = createFrameLoop({
    host: {
      ready: () => Promise.resolve(),
      render: (tick) => {
        ticks.push(tick);
        return report();
      },
      gpuTelemetry: () => ({
        framesInFlight: options.inFlight?.() ?? 0,
        submittedFrames: 0,
        completedFrames: 0,
        lastCompletionMs: null,
      }),
    },
    keepAlive: options.keepAlive,
    requestFrame: (callback) => callbacks.push(callback),
    cancelFrame: () => {},
  });
  const advance = (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 1000 / 60;
      const pending = callbacks.splice(0);
      for (const callback of pending) callback(now);
    }
  };
  return { loop, ticks, advance, pendingFrames: () => callbacks.length };
};

describe("free-running frame loop", () => {
  it("renders on every tick while kept alive, whatever the GPU still owes", () => {
    let alive = true;
    let gpuFrames = 2;
    const { loop, ticks, advance, pendingFrames } = harness({
      keepAlive: () => alive,
      inFlight: () => gpuFrames,
    });
    loop.invalidate();
    advance(10);
    expect(ticks).toHaveLength(10);
    expect(ticks[0]!.intervalMs).toBeNull();
    expect(ticks[5]!.intervalMs).toBeCloseTo(1000 / 60);
    gpuFrames = 3;
    advance(3);
    expect(ticks).toHaveLength(10);
    expect(loop.stats().inFlightSkips).toBe(3);
    gpuFrames = 0;
    advance(1);
    expect(ticks.at(-1)!.intervalMs).toBeCloseTo((4 * 1000) / 60);
    alive = false;
    advance(2);
    expect(pendingFrames()).toBe(0);
    expect(loop.stats().renderedFrames).toBe(11);
  });

  it("idles until invalidated and restarts its interval after idle", () => {
    const { loop, ticks, advance, pendingFrames } = harness();
    loop.invalidate();
    advance(3);
    expect(ticks).toHaveLength(1);
    expect(pendingFrames()).toBe(0);
    loop.invalidate();
    advance(1);
    expect(ticks).toHaveLength(2);
    expect(ticks[1]!.intervalMs).toBeNull();
  });
});

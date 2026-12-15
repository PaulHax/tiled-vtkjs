import { describe, expect, it } from "vitest";

import { createFrameLoop, type RenderTick } from "./frameLoop";
import type { FrameReport } from "./sceneHost";

const frameReport: FrameReport = {
  frame: 0,
  uploadsPending: false,
  pipelinesPending: false,
  residentBytes: 0,
  uploadJobs: 0,
  cpuPrepareMs: 0,
  cpuSubmitMs: 0,
  surfaceLayerMs: 0,
  uploadMs: 0,
  queueWaitMs: 0,
};

const createTestLoop = (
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
        return frameReport;
      },
      gpuTelemetry: () => ({
        framesInFlight: options.inFlight?.() ?? 0,
      }),
    },
    keepAlive: options.keepAlive,
    requestFrame: (callback) => callbacks.push(callback),
    cancelFrame: () => {},
    requestTask: (callback) => callbacks.push(callback),
  });
  const advance = (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 1000 / 60;
      for (const callback of callbacks.splice(0)) callback(now);
    }
  };
  return { loop, ticks, advance, pendingFrames: () => callbacks.length };
};

describe("frame scheduling", () => {
  it("pauses above two outstanding frames and includes skipped time on resume", () => {
    let alive = true;
    let inFlight = 2;
    const { loop, ticks, advance, pendingFrames } = createTestLoop({
      keepAlive: () => alive,
      inFlight: () => inFlight,
    });
    loop.invalidate();
    advance(10);
    expect(ticks).toHaveLength(10);
    expect(ticks[0]!.intervalMs).toBeNull();
    expect(ticks[5]!.intervalMs).toBeCloseTo(1000 / 60);
    inFlight = 3;
    advance(3);
    expect(ticks).toHaveLength(10);
    expect(loop.stats().inFlightSkips).toBe(3);
    inFlight = 0;
    advance(1);
    expect(ticks.at(-1)!.intervalMs).toBeCloseTo((4 * 1000) / 60);
    alive = false;
    advance(2);
    expect(pendingFrames()).toBe(0);
    expect(loop.stats().renderedFrames).toBe(11);
  });

  it("stays idle if device setup finishes after disposal", async () => {
    const ready = Promise.resolve();
    let frameRequests = 0;
    const loop = createFrameLoop({
      host: {
        ready: () => ready,
        render: () => null,
        gpuTelemetry: () => ({ framesInFlight: 0 }),
      },
      requestTask: (callback) => callback(),
      requestFrame: () => ++frameRequests,
      cancelFrame: () => {},
    });
    loop.invalidate();
    expect(frameRequests).toBe(1);
    loop.dispose();
    await ready;
    expect(frameRequests).toBe(1);
    expect(loop.stats().running).toBe(false);
  });

  it("starts a fresh interval after idle", () => {
    const { loop, ticks, advance, pendingFrames } = createTestLoop();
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

it("cancels one pending frame even when its handle is zero", () => {
  const cancelled: number[] = [];
  let frameRequests = 0;
  const loop = createFrameLoop({
    host: {
      ready: async () => {},
      render: () => frameReport,
      gpuTelemetry: () => ({ framesInFlight: 0 }),
    },
    requestTask: (callback) => callback(),
    requestFrame: () => frameRequests++,
    cancelFrame: (id) => cancelled.push(id),
  });
  loop.invalidate();
  loop.invalidate();
  expect(frameRequests).toBe(1);
  loop.dispose();
  expect(cancelled).toEqual([0]);
});

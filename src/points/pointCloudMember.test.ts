import { describe, expect, it, vi } from "vitest";

import { perspectiveView } from "../../test/helpers";
import { createMemoryPool } from "../core/memoryPool";
import { ROOT_KEY } from "./octree";
import { createHttpTileSource, PCT1_HEADER_BYTES } from "./httpTileSource";
import {
  createPointCloudMember,
  type PointCloudMemberConfig,
  type PointCloudMemberStats,
} from "./pointCloudMember";
import { createStreamedSceneCoordinator } from "../core/streamedSceneCoordinator";
import {
  createSubmissionFrameBudget,
  createSubmissionScheduler,
} from "../core/submissionScheduler";
import type { StreamedMemberContext } from "../core/streamedMember";
import type { TileSource } from "./tileSource";
const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const VIEW = perspectiveView({ position: [0, 0, -1] });

const source = (pointCount = 1_000_000): TileSource => ({
  metadata: () => ({ pointCount }),
  nodes: async () => [
    {
      key: ROOT_KEY,
      pointCount,
      bounds: { min: [-1, -1, -0.5], max: [1, 1, 0.5] },
      spacing: 1,
      children: [],
    },
  ],
  loadTile: async () => ({
    origin: [0, 0, 0],
    positions: new Float32Array(pointCount * 3),
    pointCount,
  }),
});

const makeContext = (memory = createMemoryPool({ totalBytes: 64_000_000 })) => {
  const renderer = {
    addActor: vi.fn(),
    removeActor: vi.fn(),
  };
  const scheduleRender = vi.fn();
  const context: StreamedMemberContext = {
    renderer,
    scheduleRender,
    memory,
    submissions: createSubmissionScheduler({
      scheduleRender,
      maxTimeMsPerFrame: 100,
      now: () => 0,
    }),
    devicePixelRatio: 1,
    onWorkChange: vi.fn(),
  };
  return { context, renderer };
};

const config = (
  overrides: Partial<PointCloudMemberConfig> = {},
): PointCloudMemberConfig => ({
  source: source(),
  pointCount: 1_000_000,
  presentation: { mode: "fixed", diameterCssPx: 2 },
  adaptive: true,
  adaptiveOptions: { minBudget: 1, maxBudget: 1_000_000 },
  selectionDelayMs: 0,
  ...overrides,
});

const preparationView = (
  memory = createMemoryPool({ totalBytes: 16_000 }),
  budget = createSubmissionFrameBudget(160, 100),
) => {
  const { context } = makeContext(memory);
  const paint = vi.fn();
  const submissions = createSubmissionScheduler({
    budget,
    scheduleRender: paint,
    now: () => 0,
  });
  let queueSize = 0;
  let resolveQueue: (() => void) | undefined;
  const onWorkChange = (): void => {
    if (submissions.stats().queuedJobs >= queueSize) resolveQueue?.();
  };
  const whenQueued = (count: number): Promise<void> => {
    if (submissions.stats().queuedJobs >= count) return Promise.resolve();
    queueSize = count;
    return new Promise((resolve) => {
      resolveQueue = resolve;
    });
  };
  const createPoint = (
    sourceConfig = config({ source: source(1), pointCount: 1 }),
  ) => {
    const point = createPointCloudMember(
      { ...context, submissions, scheduleRender: paint, onWorkChange },
      sourceConfig,
    );
    point.applyAllocation({
      qualityFraction: 1,
      memoryBudgetBytes: 1024,
      regime: "stationary",
    });
    point.setCamera(VIEW);
    return point;
  };
  return {
    paint,
    submissions,
    createPoint,
    whenQueued,
  };
};

describe("createPointCloudMember", () => {
  it.each([false, true])(
    "shares revision-scoped HTTP payloads across independent views (late=%s)",
    async (late) => {
      const memory = createMemoryPool({ totalBytes: 16_000 });
      const first = preparationView(memory);
      const second = preparationView(memory);
      const buffer = new ArrayBuffer(PCT1_HEADER_BYTES + 12);
      const header = new DataView(buffer);
      header.setUint32(0, 0x31544350, true);
      header.setUint32(4, 1, true);
      const fetch = vi.fn(async (input: string) =>
        input.endsWith(".json")
          ? Response.json({
              nodes: {
                "0-0-0-0": {
                  pointCount: 1,
                  bounds: { min: [-1, -1, -0.5], max: [1, 1, 0.5] },
                  spacing: 1,
                  children: [],
                },
              },
            })
          : new Response(buffer.slice(0)),
      );
      vi.stubGlobal("fetch", fetch);
      const makeSource = () =>
        createHttpTileSource({
          endpoint: "/points/r1",
          metadata: { pointCount: 1 },
        });
      const pointConfig = () => config({ source: makeSource(), pointCount: 1 });
      const draw = async (view: ReturnType<typeof preparationView>) => {
        await view.whenQueued(1);
        view.submissions.prepareFrame(1, false);
        view.submissions.prepareFrame(1, true);
      };
      const a = first.createPoint(pointConfig());
      let b: ReturnType<typeof createPointCloudMember> | undefined;
      try {
        const firstDrawn = draw(first);
        if (late) await firstDrawn;
        b = second.createPoint(pointConfig());
        await firstDrawn;
        await draw(second);
        expect(a.pick(VIEW, 50, 50)?.status).toBe("hit");
        expect(b.pick(VIEW, 50, 50)?.status).toBe("hit");
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
          "/points/r1/hierarchy/0-0-0-0.json",
          "/points/r1/tile/0-0-0-0.bin",
        ]);
        expect(memory.stats().cpuRetainedBytes).toBe(buffer.byteLength);
        a.dispose();
        expect(b.pick(VIEW, 50, 50)?.status).toBe("hit");
        expect(memory.stats().cpuRetainedBytes).toBe(buffer.byteLength);
      } finally {
        a.dispose();
        b?.dispose();
        first.submissions.dispose();
        second.submissions.dispose();
        vi.unstubAllGlobals();
      }
      expect(memory.stats()).toMatchObject({
        activeOperations: 0,
        cpuRetainedBytes: 0,
        cpuReservedBytes: 0,
        rendererBytes: 0,
      });
    },
  );

  it("maps configured maximum and normalized quality to point budget", () => {
    const { context } = makeContext();
    const member = createPointCloudMember(context, config());
    member.applyAllocation({
      qualityFraction: 0.5,
      memoryBudgetBytes: 32_000_000,
      regime: "stationary",
    });
    expect(member.stats()).toMatchObject({
      minimumPointBudget: 1,
      configuredPointCeiling: 1_000_000,
      fullPointCeiling: 1_000_000,
      controller: { pointBudget: 500_000 },
    });
    member.dispose();
  });

  it("reports an unconfigured adaptive point ceiling on the point member", () => {
    const { context } = makeContext();
    const member = createPointCloudMember(
      context,
      config({ adaptiveOptions: { minBudget: 10 } }),
    );
    expect(member.stats()).toMatchObject({
      minimumPointBudget: 10,
      configuredPointCeiling: null,
    });
    member.dispose();
  });

  it("maps the byte ceiling with measured/fallback bytes per point", () => {
    const { context } = makeContext();
    const member = createPointCloudMember(context, config());
    member.applyAllocation({
      qualityFraction: 0.5,
      memoryBudgetBytes: 400_000 * 16,
      regime: "stationary",
    });
    expect((member.stats() as any).controller.memoryCeilingPoints).toBe(
      400_000,
    );
    expect((member.stats() as any).controller.pointBudget).toBe(200_000);
    member.dispose();
  });

  it("retains stationary selection and thins density while moving", () => {
    const { context } = makeContext();
    const member = createPointCloudMember(context, config());
    member.applyAllocation({
      qualityFraction: 1,
      memoryBudgetBytes: 32_000_000,
      regime: "stationary",
    });
    member.applyAllocation({
      qualityFraction: 0.25,
      memoryBudgetBytes: 32_000_000,
      regime: "moving",
    });
    expect((member.stats() as any).controller).toMatchObject({
      pointBudget: 1_000_000,
      densityFraction: 0.25,
    });
    member.dispose();
  });

  it("caps normalized allocation at current camera demand", async () => {
    const { context } = makeContext();
    const member = createPointCloudMember(
      context,
      config({ source: source(100_000), pointCount: 1_000_000 }),
    );
    member.applyAllocation({
      qualityFraction: 1,
      memoryBudgetBytes: 32_000_000,
      regime: "stationary",
    });
    member.setCamera(VIEW);
    await settle();
    expect(member.governorInputs().qualityDemand).toBeCloseTo(0.1);
    member.applyAllocation({
      qualityFraction: 0.5,
      memoryBudgetBytes: 32_000_000,
      regime: "stationary",
    });
    expect((member.stats() as any).controller.pointBudget).toBe(100_000);
    member.dispose();
  });

  it("reports a tile waiting out a retry as outstanding work", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { context } = makeContext();
      const flaky = source(100);
      let failing = true;
      const member = createPointCloudMember(
        context,
        config({
          source: {
            ...flaky,
            loadTile: (key, options) =>
              failing
                ? Promise.reject(new Error("500"))
                : flaky.loadTile(key, options),
          },
          pointCount: 100,
        }),
      );
      member.applyAllocation({
        qualityFraction: 1,
        memoryBudgetBytes: 32_000_000,
        regime: "stationary",
      });
      member.setCamera(VIEW);
      await vi.advanceTimersByTimeAsync(0);
      expect(member.governorInputs()).toMatchObject({
        physicalTileOperations: 0,
        physicalHierarchyOperations: 0,
        work: { operations: 1 },
      });

      failing = false;
      await vi.advanceTimersByTimeAsync(1_000);
      context.submissions.prepareFrame();
      expect(member.governorInputs().work.operations).toBe(0);
      member.dispose();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("draws a visible cloud whose root alone exceeds the minimum budget", async () => {
    const rootPoints = 250_000;
    const coordinator = createStreamedSceneCoordinator({
      scheduleRender: vi.fn(),
      memory: createMemoryPool({ totalBytes: 512 * 1024 * 1024 }),
    });
    const member = createPointCloudMember(
      coordinator.context({ addActor: vi.fn(), removeActor: vi.fn() }),
      config({
        source: {
          ...source(rootPoints),
          metadata: () => ({ pointCount: rootPoints + 50_000 }),
          nodes: async () => [
            {
              key: ROOT_KEY,
              pointCount: rootPoints,
              bounds: { min: [-1, -1, -0.5], max: [1, 1, 0.5] },
              spacing: 1,
              children: [{ level: 1, x: 0, y: 0, z: 0 }],
            },
            {
              key: { level: 1, x: 0, y: 0, z: 0 },
              pointCount: 50_000,
              bounds: { min: [-1, -1, -0.5], max: [0, 0, 0] },
              spacing: 0.5,
              children: [],
            },
          ],
        },
        adaptive: true,
        selectionDelayMs: 0,
      }),
    );
    coordinator
      .register(member, { id: "cloud", qualityManaged: true })
      .setCamera(VIEW);
    for (let frame = 1; frame <= 10; frame += 1) {
      await settle();
      coordinator.prepareFrame(frame);
      coordinator.recordHostFrame({ hostFrameMs: 10 });
    }
    const stats = member.stats() as PointCloudMemberStats;
    expect(stats.controller.residentTiles).toBeGreaterThan(0);
    coordinator.dispose();
  });

  it("delegates submitted-point picking and positive occlusion depth", async () => {
    const { context } = makeContext();
    const member = createPointCloudMember(
      context,
      config({ source: source(1), pointCount: 1 }),
    );
    member.applyAllocation({
      qualityFraction: 1,
      memoryBudgetBytes: 1024,
      regime: "stationary",
    });
    member.setCamera(VIEW);
    await settle();
    expect(member.pick(VIEW, 50, 50)).toEqual({ status: "miss" });
    context.submissions.prepareFrame();
    const pick = member.pick(VIEW, 50, 50);
    expect(pick).toMatchObject({ status: "hit", rayDepth: 1 });
    expect(member.occlusionDepth(VIEW, 50, 50)).toEqual({
      status: "hit",
      rayDepth: 1,
    });
    member.dispose();
  });

  it("never self-registers with the page memory pool", () => {
    const memory = createMemoryPool({ totalBytes: 1_000 });
    const { context } = makeContext(memory);
    const member = createPointCloudMember(context, config());
    expect(memory.memberCount()).toBe(0);
    member.dispose();
  });

  it("keeps displayed points and a persistent refusal when a lower limit cannot fit their root", async () => {
    const memory = createMemoryPool({ totalBytes: 1024 });
    const coordinator = createStreamedSceneCoordinator({
      memory,
      scheduleRender: vi.fn(),
    });
    const onResourceState = vi.fn();
    const member = createPointCloudMember(
      coordinator.context({ addActor: vi.fn(), removeActor: vi.fn() }),
      config({
        source: source(1),
        pointCount: 1,
        pointBudget: 1,
        adaptive: false,
        onResourceState,
      }),
    );
    coordinator.register(member).setCamera(VIEW);
    await settle();
    coordinator.prepareFrame(1);
    await settle();
    coordinator.prepareFrame(2);
    expect((member.stats() as PointCloudMemberStats).renderer.drawnPoints).toBe(
      1,
    );
    memory.configure({ totalBytes: 50 });
    coordinator.prepareFrame(3);
    await settle();
    coordinator.prepareFrame(4);
    expect(member.stats()).toMatchObject({
      resourceState: { status: "blocked", domain: "renderer" },
      renderer: { drawnPoints: 1 },
    });
    memory.configure({ totalBytes: 1024 });
    coordinator.prepareFrame(5);
    await settle();
    coordinator.prepareFrame(6);
    expect(member.stats()).toMatchObject({
      resourceState: { status: "ready" },
      renderer: { drawnPoints: 1 },
    });
    expect(onResourceState).toHaveBeenLastCalledWith({ status: "ready" });
    coordinator.dispose();
  });

  it("integrates coordinator quality, memory, live DPR, and config lifecycle", async () => {
    const memory = createMemoryPool({ totalBytes: 16_000 });
    const scheduleRender = vi.fn();
    const renderer = { addActor: vi.fn(), removeActor: vi.fn() };
    const coordinator = createStreamedSceneCoordinator({
      scheduleRender,
      memory,
    });
    const initial = config({
      source: source(1_000),
      pointCount: 1_000,
      adaptive: false,
      pointBudget: 1_000,
    });
    const member = createPointCloudMember(
      coordinator.context(renderer, 1),
      initial,
    );
    const registration = coordinator.register(member, {
      id: "cloud",
      qualityManaged: false,
    });
    registration.setCamera(VIEW);
    await settle();
    coordinator.prepareFrame(1);
    let stats = member.stats() as PointCloudMemberStats;
    expect(memory.memberCount()).toBe(1);
    expect(stats.allocation).toMatchObject({
      qualityFraction: 1,
      memoryBudgetBytes: 15_064,
    });
    expect(stats.controller).toMatchObject({
      pointBudget: 1_000,
      memoryCeilingPoints: 1_000,
    });

    registration.setDevicePixelRatio(2);
    registration.setConfig({
      ...initial,
      presentation: { mode: "fixed", diameterCssPx: 5 },
      refinementCutoffPx: 2,
    });
    stats = member.stats() as PointCloudMemberStats;
    expect(stats.renderer.devicePixelRatio).toBe(2);
    expect(stats.controller.presentation).toMatchObject({
      diameterCssPx: 5,
    });
    expect(stats.controller.refinementCutoffPx).toBe(2);

    registration.setActive(false);
    expect(memory.memberCount()).toBe(0);
    expect((member.stats() as PointCloudMemberStats).controller.active).toBe(
      false,
    );
    coordinator.dispose();
  });
});

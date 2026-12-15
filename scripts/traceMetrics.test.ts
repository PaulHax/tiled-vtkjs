import { describe, expect, it } from "vitest";

import {
  BUSY_LOAD_PER_CORE,
  adjustmentsOf,
  churnMetrics,
  detailKnobOf,
  holdReasonsOf,
  machineLoadOf,
  movementOf,
  settledDetailOf,
  type Adjustment,
  type TraceMember,
} from "./traceMetrics.ts";

describe("settled frame detection", () => {
  const indicator = (workPending: boolean) => ({
    type: "state",
    reason: "marker:settled-after-replay",
    state: {
      coordinator: {
        uploadsPending: false,
        motion: { moving: false, held: false },
        workPending,
      },
      members: [{ kind: "pointCloud", drawnPoints: 8_101_165 }],
    },
  });
  it("reads the recorded settlement frame", () => {
    expect(settledDetailOf({ events: [indicator(false)] }).confirmed).toBe(
      true,
    );
  });
  it("defers settlement until queued frames render", () => {
    const pending = indicator(false);
    pending.state.coordinator.uploadsPending = true;
    expect(settledDetailOf({ events: [pending] }).confirmed).toBe(false);
  });
  it("rejects frames that still refine", () => {
    expect(settledDetailOf({ events: [indicator(true)] })).toMatchObject({
      confirmed: false,
      drawnPoints: null,
    });
    expect(settledDetailOf({ events: [] })).toMatchObject({
      confirmed: false,
      drawnPoints: null,
    });
  });
  it("uses the recorded marker even if more frames arrive", () => {
    const earlier = {
      type: "frame",
      state: { members: [{ kind: "pointCloud", drawnPoints: 14_332_066 }] },
    };
    expect(
      settledDetailOf({ events: [earlier, indicator(false)] }),
    ).toMatchObject({ confirmed: true, drawnPoints: 8_101_165 });
  });
});

type NumericFields = {
  allocated: number;
  density?: number;
  sse?: number;
  points?: number;
  tiles?: number;
};

const pointCloud = (
  identifier: string,
  { allocated, density, points, tiles: tileSet }: NumericFields,
): TraceMember => ({
  kind: "pointCloud",
  id: identifier,
  allocation: { qualityFraction: allocated },
  densityFraction: density,
  drawnPoints: points ?? 0,
  drawnTiles: tileSet ?? 0,
});

const mesh = (
  identifier: string,
  { allocated, sse, tiles: tileSet }: NumericFields,
): TraceMember => ({
  kind: "tiles3d",
  id: identifier,
  allocation: { qualityFraction: allocated },
  sseMultiplier: sse,
  drawnTriangles: 0,
  drawnTiles: tileSet ?? 0,
});

const frameState = (
  atMs: number,
  members: TraceMember[],
  adjustment?: Adjustment,
) => ({
  type: "frame",
  atMs,
  state: {
    coordinator: {
      governor: {
        regime: "interaction",
        viewQualityFraction: members[0]?.allocation?.qualityFraction ?? 1,
        ...(adjustment === undefined ? {} : { lastAdjustment: adjustment }),
      },
    },
    members,
  },
});

const hold = (atMs: number, reason: string, fromFraction = 0.5) => ({
  atMs,
  direction: "none",
  reason,
  fromFraction,
  toFraction: fromFraction,
  estimateMs: 20,
});

describe("movementOf", () => {
  it("counts reversals separately from steady refinement", () => {
    expect(movementOf([0.2, 0.4, 0.6, 0.8, 1])).toMatchObject({
      changes: 4,
      reversals: 0,
    });
    expect(movementOf([0.5, 1, 0.5, 1, 0.5])).toMatchObject({
      changes: 4,
      reversals: 3,
    });
  });

  it("finds no churn in a constant series", () => {
    expect(movementOf([1, 1, 1, 1])).toMatchObject({
      changes: 0,
      reversals: 0,
      distinct: 1,
      turnover: 0,
      read: 4,
    });
  });

  it("divides turnover by the larger sample size", () => {
    expect(movementOf([1, 0.5, 1]).turnover).toBeCloseTo(1);
    expect(movementOf([1, 0.5]).turnover).toBeCloseTo(0.5);
  });

  it("omits absent observations", () => {
    expect(movementOf([1, null, 1, undefined, Number.NaN, 1])).toMatchObject({
      changes: 0,
      distinct: 1,
      read: 3,
    });
  });

  it("pairs churn with its sample size", () => {
    expect(movementOf([null, null]).read).toBe(0);
    expect(movementOf([]).read).toBe(0);
  });

  it("ignores rounding below the quantization step", () => {
    const noisy = movementOf([0.5, 0.5 + 1e-12, 0.5 - 1e-12]);
    expect(noisy.changes).toBe(0);
    expect(noisy.distinct).toBe(1);
  });
});

describe("adjustmentsOf", () => {
  it("deduplicates repeated observations", () => {
    const cut = {
      atMs: 5,
      direction: "decrease",
      reason: "emergency-cut",
      fromFraction: 1,
      toFraction: 0.5,
      estimateMs: null,
    };
    const restore = {
      atMs: 9,
      direction: "increase",
      reason: "emergency-restore",
      fromFraction: 0.5,
      toFraction: 1,
      estimateMs: null,
    };
    const frames = [
      frameState(0, [], cut),
      frameState(1, [], cut),
      frameState(2, [], cut),
      frameState(3, [], restore),
    ];
    expect(adjustmentsOf(frames).map((entry) => entry.reason)).toEqual([
      "emergency-cut",
      "emergency-restore",
    ]);
  });

  it("counts matching outcomes at different times", () => {
    const frames = [
      hold(1, "within-hysteresis"),
      hold(2, "within-hysteresis"),
    ].map((adjustment, index) => frameState(index, [], adjustment));
    expect(adjustmentsOf(frames)).toHaveLength(2);
  });

  it("keeps distinct outcomes at the same instant", () => {
    const frames = [
      frameState(0, [], hold(7, "cooldown")),
      frameState(1, [], hold(7, "within-hysteresis")),
    ];
    expect(adjustmentsOf(frames)).toHaveLength(2);
  });
});

describe("holdReasonsOf", () => {
  it("reports quality floors separately from convergence", () => {
    const held = holdReasonsOf([
      hold(1, "within-hysteresis", 0.5),
      hold(2, "clamped", 0.05),
      hold(3, "clamped", 0.05),
      hold(4, "clamped", 1),
      hold(5, "cooldown", 0.5),
      hold(6, "insufficient-samples", 0.5),
      {
        ...hold(7, "above-target", 0.5),
        direction: "decrease",
        toFraction: 0.25,
      },
    ]);
    expect(held).toEqual({
      withinHysteresis: 1,
      clampedAtFloor: 2,
      clampedAtCeiling: 1,
      clampedInterior: 0,
      cooldown: 1,
      insufficientSamples: 1,
    });
  });
});

describe("churnMetrics", () => {
  it("aggregates across datasets", () => {
    const frames = [0, 16, 32, 48].map((atMs, index) =>
      frameState(atMs, [
        mesh("m", { allocated: 1, sse: 1, tiles: 4 }),
        pointCloud("p", {
          allocated: 1,
          density: index % 2 === 0 ? 0.5 : 0.25,
          tiles: 3,
        }),
      ]),
    );
    const churn = churnMetrics(frames);
    expect(churn.members.map((member) => member.id)).toEqual(["m", "p"]);
    expect(churn.members[0]!.detail).toMatchObject({
      changes: 0,
      reversals: 0,
    });
    expect(churn.members[1]!.detail).toMatchObject({
      changes: 3,
      reversals: 2,
    });
    expect(churn.detail).toMatchObject({ changes: 3, reversals: 2 });
  });

  it("separates displayed detail from the allocation", () => {
    const frames = [0, 16, 32].map((atMs, index) =>
      frameState(atMs, [
        pointCloud("p", {
          allocated: 0.2 + index * 0.1,
          density: 0.9 - index * 0.1,
        }),
      ]),
    );
    const churn = churnMetrics(frames);
    expect(churn.members[0]!.detail).toMatchObject({
      increases: 0,
      decreases: 2,
    });
    expect(churn.members[0]!.allocated).toMatchObject({
      increases: 2,
      decreases: 0,
    });
  });

  it("tracks existing members as others join", () => {
    const cloud = pointCloud("p", { allocated: 1, density: 0.5, tiles: 2 });
    const frames = [
      frameState(0, [cloud]),
      frameState(16, [mesh("m", { allocated: 1, sse: 8, tiles: 5 }), cloud]),
      frameState(32, [mesh("m", { allocated: 1, sse: 8, tiles: 5 }), cloud]),
    ];
    const churn = churnMetrics(frames);
    const byId = Object.fromEntries(churn.members.map((m) => [m.id, m]));
    expect(byId.p!.detail).toMatchObject({ changes: 0, read: 3 });
    expect(byId.m!.detail).toMatchObject({ changes: 0, read: 2 });
  });

  it("measures tile turnover within each dataset", () => {
    const frames = [0, 16].map((atMs, index) =>
      frameState(atMs, [
        mesh("m", { allocated: 1, sse: 1, tiles: index === 0 ? 4 : 8 }),
        pointCloud("p", {
          allocated: 1,
          density: 0.5,
          tiles: index === 0 ? 8 : 4,
        }),
      ]),
    );
    const churn = churnMetrics(frames);
    expect(churn.tiles).toMatchObject({ adds: 4, removes: 4 });
  });

  it("counts emergency reductions and recoveries", () => {
    const churn = churnMetrics([
      frameState(0, [], {
        atMs: 0,
        direction: "decrease",
        reason: "emergency-cut",
        fromFraction: 1,
        toFraction: 0.5,
        estimateMs: null,
      }),
      frameState(16, [], hold(16, "within-hysteresis")),
    ]);
    expect(churn.governorMoves).toMatchObject({
      count: 1,
      emergencyCuts: 1,
      emergencyRestores: 0,
    });
    expect(churn.held.withinHysteresis).toBe(1);
  });

  it("reports no observations for empty phases", () => {
    expect(churnMetrics([]).detail).toMatchObject({ read: 0, changes: 0 });
  });
});

describe("detailKnobOf", () => {
  it("selects a detail metric by member type", () => {
    expect(detailKnobOf({ kind: "pointCloud", densityFraction: 0.25 })).toBe(
      0.25,
    );
    expect(detailKnobOf({ kind: "tiles3d", sseMultiplier: 2 })).toBe(2);
  });
});

describe("machineLoadOf", () => {
  const sample = (perCore: number) => ({
    loadAvg1: perCore * 8,
    cores: 8,
    perCore,
  });

  it("keeps browser samples even without CPU readings", () => {
    expect(
      machineLoadOf({
        machine: {
          loadBefore: { browserProcesses: 0 },
          loadAfter: { browserProcesses: 10 },
        },
      }),
    ).toMatchObject({ perCore: null, browserProcesses: 10, known: false });
    expect(machineLoadOf({}).browserProcesses).toBeNull();
  });

  it("preserves measured zeroes", () => {
    expect(machineLoadOf({ machine: { loadBefore: sample(0) } })).toMatchObject(
      {
        perCore: 0,
        known: true,
        busy: false,
      },
    );
  });

  it("takes the maximum load at either endpoint", () => {
    expect(
      machineLoadOf({
        machine: { loadBefore: sample(0.1), loadAfter: sample(1.2) },
      }),
    ).toMatchObject({ perCore: 1.2, busy: true, known: true });
  });

  it("labels light CPU usage as quiet", () => {
    expect(
      machineLoadOf({
        machine: { loadBefore: sample(0.05), loadAfter: sample(0.2) },
      }),
    ).toMatchObject({ busy: false, known: true });
  });

  it("does not infer load without a measurement", () => {
    expect(machineLoadOf({})).toMatchObject({
      perCore: null,
      busy: false,
      known: false,
    });
    expect(
      machineLoadOf({ machine: { loadBefore: { cores: 8 }, loadAfter: {} } }),
    ).toMatchObject({
      busy: false,
      known: false,
    });
  });

  it("flags half a core of contention as busy", () => {
    expect(BUSY_LOAD_PER_CORE).toBe(0.5);
    expect(
      machineLoadOf({
        machine: { loadBefore: sample(0.51), loadAfter: sample(0.1) },
      }).busy,
    ).toBe(true);
    expect(
      machineLoadOf({
        machine: { loadBefore: sample(0.49), loadAfter: sample(0.1) },
      }).busy,
    ).toBe(false);
  });
});

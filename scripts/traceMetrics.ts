// Pair visible detail with frame time.

import type { MotionState } from "../src/core/motionSignal";
import { coordinatorConverged } from "./sceneConvergence.ts";

export type Adjustment = {
  atMs: number;
  reason: string;
  direction: string;
  fromFraction: number;
  toFraction: number;
  estimateMs?: number | null;
};
type FrameGovernor = {
  regime?: string;
  viewQualityFraction?: number;
  lastAdjustment?: Adjustment | null;
};
type Scheduler = {
  governor?: FrameGovernor;
  viewQualityFraction?: number;
  motion?: MotionState;
  workPending?: boolean;
  uploadsPending?: boolean;
  submissions?: { queuedJobs?: number };
};
export type TraceMember = {
  kind?: string;
  id?: string;
  label?: string;
  drawnPoints?: number;
  drawnTiles?: number;
  drawnTriangles?: number;
  gpuResidentBytes?: number;
  residentGeometryBytes?: number;
  residentTextureBytes?: number;
  maximumScreenSpaceErrorPx?: number;
  effectiveScreenSpaceErrorPx?: number;
  densityFraction?: number | null;
  pointBudget?: number | null;
  sseMultiplier?: number;
  allocation?: { qualityFraction?: number };
};
type TraceSnapshot = {
  coordinator?: Scheduler;
  governor?: FrameGovernor;
  members?: TraceMember[];
  source?: string;
  controller?: { densityFraction?: number; pointBudget?: number };
  adapter?: {
    drawnPoints?: number;
    drawnTiles?: number;
    gpuResidentBytes?: number;
  };
};
export type Snapshot = { state?: TraceSnapshot | null };
export type TimedSnapshot = Snapshot & { atMs: number };
export type TraceFrame = Snapshot & {
  type: "frame";
  atMs: number;
  rafIntervalMs: number;
  vtkCpuMs: number;
  gpuMs: number | null;
  gpuStatus: string;
  clean: boolean;
  contamination?: readonly string[];
};
type StateEvent = Snapshot & {
  type: "state";
  atMs: number;
  reason: string;
};
type LongTask = { type: "long-task"; atMs: number; durationMs: number };
type RecordedEvent =
  | TraceFrame
  | StateEvent
  | LongTask
  | { type: "session" | "work"; atMs: number };
export type Trace = {
  schemaVersion: number;
  stoppedAt: string | null;
  environment: {
    viewport: {
      widthCssPx: number;
      heightCssPx: number;
      devicePixelRatio: number;
    };
    webgpu: { renderer: string | null; softwareRenderer: boolean };
  };
  summary: { durationMs: number; longTasks: number; cleanFrames: number };
  events: readonly RecordedEvent[];
};
type LoadMeasurement = {
  perCore?: number;
  browserProcesses?: number;
  cores?: number;
};
type Maybe = number | null | undefined;

export const longTasksOf = (eventTrace: Trace) =>
  eventTrace.events.filter((evt): evt is LongTask => evt.type === "long-task");

export const percentile = (ordered: readonly number[], fraction: number) => {
  if (ordered.length === 0) return null;
  const rank = (ordered.length - 1) * fraction;
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return ordered[low]!;
  return ordered[low]! + (ordered[high]! - ordered[low]!) * (rank - low);
};

const summarizeSamples = (values: readonly number[]) => {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    count: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted.at(-1) ?? null,
    mean: meanOf(sorted),
  };
};

const meanOf = (items: readonly number[]) =>
  items.length === 0
    ? null
    : items.reduce((sum, value) => sum + value, 0) / items.length;

export const framesOf = (eventTrace: Trace) =>
  eventTrace.events.filter((evt): evt is TraceFrame => evt.type === "frame");

export const markerTimes = (eventTrace: Trace) => {
  const timings = new Map<string, number>();
  for (const event of eventTrace.events) {
    if (event.type !== "state") continue;
    if (event.reason.startsWith("marker:")) {
      timings.set(event.reason.slice("marker:".length), event.atMs);
    }
  }
  return timings;
};

// Only the explorer nests its governor under the coordinator.

const governorRegime = (frame: Snapshot) =>
  frame.state?.coordinator?.governor?.regime ??
  frame.state?.governor?.regime ??
  null;

export const isMoving = (frame: Snapshot) =>
  governorRegime(frame) === "interaction";

// Adapt standalone controllers to the explorer schema.
const traceMembers = (frame: Snapshot): TraceMember[] => {
  const state = frame.state;
  if (state === null || state === undefined) return [];
  if (Array.isArray(state.members)) return state.members;
  if (state.controller || state.adapter) {
    return [
      {
        kind: "pointCloud",
        id: "cloud",
        label: state.source ?? "point cloud",
        drawnPoints: state.adapter?.drawnPoints ?? 0,
        drawnTiles: state.adapter?.drawnTiles ?? 0,
        gpuResidentBytes: state.adapter?.gpuResidentBytes ?? 0,
        densityFraction: state.controller?.densityFraction ?? null,
        pointBudget: state.controller?.pointBudget ?? null,
      },
    ];
  }
  return [];
};

export const detailOf = (frameState: Snapshot) => {
  let drawnPoints = 0;
  let drawnTriangles = 0;
  let drawnTiles = 0;
  let residentBytes = 0;
  let peakSse: number | null = null;
  for (const member of traceMembers(frameState)) {
    if (member.kind === "points" || member.kind === "pointCloud") {
      drawnPoints += member.drawnPoints ?? 0;
      drawnTiles += member.drawnTiles ?? 0;
      residentBytes += member.gpuResidentBytes ?? 0;
    } else {
      drawnTriangles += member.drawnTriangles ?? 0;
      drawnTiles += member.drawnTiles ?? 0;
      residentBytes +=
        member.gpuResidentBytes ??
        (member.residentGeometryBytes ?? 0) +
          (member.residentTextureBytes ?? 0);
      const sse =
        member.maximumScreenSpaceErrorPx ?? member.effectiveScreenSpaceErrorPx;
      if (typeof sse === "number") {
        peakSse = peakSse === null ? sse : Math.max(peakSse, sse);
      }
    }
  }
  return {
    drawnPoints,
    drawnTriangles,
    drawnTiles,
    residentBytes,
    worstSse: peakSse,
  };
};

export const settledDetailOf = (eventTrace: {
  events: readonly (Snapshot & { type: string; reason?: string })[];
}) => {
  const marker = eventTrace.events.findLast(
    (event) =>
      event.type === "state" && event.reason === "marker:settled-after-replay",
  );
  const coordinator = marker?.state?.coordinator;
  const confirmed = coordinatorConverged(
    coordinator && {
      ...coordinator,
      uploadsPending:
        coordinator.uploadsPending ?? coordinator.submissions?.queuedJobs !== 0,
    },
  );
  return {
    confirmed,
    ...(confirmed && marker
      ? detailOf(marker)
      : {
          drawnPoints: null,
          drawnTriangles: null,
          drawnTiles: null,
          residentBytes: null,
          worstSse: null,
        }),
  };
};

export const qualityOf = (frameState: Snapshot) =>
  frameState.state?.coordinator?.viewQualityFraction ??
  frameState.state?.governor?.viewQualityFraction ??
  null;

export const phaseMetrics = (renderedFrames: readonly TraceFrame[]) => {
  const intervals = renderedFrames
    .map((frame) => frame.rafIntervalMs)
    .filter((value) => Number.isFinite(value) && value > 0);
  const cpu = renderedFrames
    .map((frame) => frame.vtkCpuMs)
    .filter((value) => Number.isFinite(value));
  const graphics = renderedFrames.flatMap((frameState) =>
    frameState.gpuStatus === "valid" && frameState.gpuMs !== null
      ? [frameState.gpuMs]
      : [],
  );
  const details = renderedFrames.map(detailOf);
  const spanMs =
    renderedFrames.length < 2
      ? 0
      : renderedFrames[renderedFrames.length - 1]!.atMs -
        renderedFrames[0]!.atMs;
  return {
    frames: renderedFrames.length,
    spanMs,
    // Elapsed time includes missed frames.
    fps: spanMs > 0 ? ((renderedFrames.length - 1) / spanMs) * 1000 : null,
    intervalMs: summarizeSamples(intervals),
    cpuMs: summarizeSamples(cpu),
    gpuMs: summarizeSamples(graphics),
    cleanShare:
      renderedFrames.length === 0
        ? null
        : renderedFrames.filter((frame) => frame.clean).length /
          renderedFrames.length,
    quality: meanOf(
      renderedFrames.map(qualityOf).filter((value) => value !== null),
    ),
    drawnPoints: meanOf(details.map((detail) => detail.drawnPoints)),
    drawnTriangles: meanOf(details.map((detail) => detail.drawnTriangles)),
    residentBytes: meanOf(details.map((detail) => detail.residentBytes)),
    worstSse: meanOf(
      details
        .map((detail) => detail.worstSse)
        .filter((item): item is number => item !== null),
    ),
  };
};

export const contaminationCounts = (renderedFrames: readonly TraceFrame[]) => {
  const totals = new Map<string, number>();
  for (const frame of renderedFrames) {
    for (const reason of frame.contamination ?? []) {
      totals.set(reason, (totals.get(reason) ?? 0) + 1);
    }
  }
  return [...totals.entries()].sort((left, right) => right[1] - left[1]);
};

export const number = (item: Maybe, digits = 1) =>
  item === null || item === undefined || !Number.isFinite(item)
    ? "n/a"
    : item.toLocaleString("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });

export const integer = (item: Maybe) =>
  item === null || item === undefined || !Number.isFinite(item)
    ? "n/a"
    : Math.round(item).toLocaleString("en-US");

export const percent = (item: Maybe) =>
  item === null || item === undefined || !Number.isFinite(item)
    ? "n/a"
    : `${(item * 100).toFixed(1)}%`;

export type Column<Row> = { title: string; value: (currentRow: Row) => string };

export const table = <Row>(
  rowCount: readonly Row[],
  columns: readonly Column<Row>[],
) => {
  const header = `| ${columns.map((column) => column.title).join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rowCount.map(
    (row) => `| ${columns.map((column) => column.value(row)).join(" | ")} |`,
  );
  return [header, rule, ...body].join("\n");
};

// Mesh detail falls as SSE rises. Point detail rises with density.
export const detailKnobOf = (layerMember: TraceMember) =>
  layerMember.kind === "pointCloud"
    ? (layerMember.densityFraction ?? null)
    : (layerMember.sseMultiplier ?? null);

// Round fractions to suppress spurious changes.
const SAME_VALUE_EPSILON = 1e-8;

const nearlyEqual = (left: number, right: number) =>
  Math.abs(left - right) <= SAME_VALUE_EPSILON;

/** Steady refinement never reverses direction. */
export const movementOf = (items: readonly Maybe[]) => {
  let changes = 0;
  let reversals = 0;
  let increases = 0;
  let decreases = 0;
  let turnover = 0;
  let previousDirection = 0;
  let prior: number | null = null;
  let read = 0;
  const unique = new Set<string>();
  for (const value of items) {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      continue;
    }
    read += 1;
    unique.add(value.toFixed(8));
    if (prior !== null && !nearlyEqual(value, prior)) {
      changes += 1;
      const direction = value > prior ? 1 : -1;
      if (direction > 0) increases += 1;
      else decreases += 1;
      if (previousDirection !== 0 && direction !== previousDirection) {
        reversals += 1;
      }
      previousDirection = direction;
      const scale = Math.max(Math.abs(value), Math.abs(prior));
      if (scale > 0) turnover += Math.abs(value - prior) / scale;
    }
    prior = value;
  }
  return {
    read,
    changes,
    reversals,
    increases,
    decreases,
    distinct: unique.size,
    turnover,
  };
};

// Time and outcome distinguish evaluations from repeated snapshots.
export const adjustmentsOf = (renderedFrames: readonly Snapshot[]) => {
  const visited = new Set<string>();
  const adjustments: (Adjustment & { regime: string | null })[] = [];
  for (const frame of renderedFrames) {
    const adjustment =
      frame.state?.coordinator?.governor?.lastAdjustment ??
      frame.state?.governor?.lastAdjustment ??
      null;
    if (adjustment === null) continue;
    const identity = `${adjustment.atMs}|${adjustment.reason}|${adjustment.fromFraction}|${adjustment.toFraction}`;
    if (visited.has(identity)) continue;
    visited.add(identity);
    adjustments.push({ ...adjustment, regime: governorRegime(frame) });
  }
  return adjustments;
};

/** A stable trace may just reflect the quality floor. */
export const holdReasonsOf = (adjustments: readonly Adjustment[]) => {
  let withinHysteresis = 0;
  let clampedAtFloor = 0;
  let clampedAtCeiling = 0;
  let clampedInterior = 0;
  let cooldown = 0;
  let insufficientSamples = 0;
  for (const adjustment of adjustments) {
    if (adjustment.direction !== "none") continue;
    if (adjustment.reason === "within-hysteresis") withinHysteresis += 1;
    else if (adjustment.reason === "cooldown") cooldown += 1;
    else if (adjustment.reason === "insufficient-samples") {
      insufficientSamples += 1;
    } else if (adjustment.reason === "clamped") {
      if (adjustment.fromFraction <= 0.0501) clampedAtFloor += 1;
      else if (adjustment.fromFraction >= 0.9999) clampedAtCeiling += 1;
      else clampedInterior += 1;
    }
  }
  return {
    withinHysteresis,
    clampedAtFloor,
    clampedAtCeiling,
    clampedInterior,
    cooldown,
    insufficientSamples,
  };
};

/** IDs survive dataset additions and removals. */
export const churnMetrics = (renderedFrames: readonly TimedSnapshot[]) => {
  const spanMs =
    renderedFrames.length < 2
      ? 0
      : renderedFrames[renderedFrames.length - 1]!.atMs -
        renderedFrames[0]!.atMs;

  const governor = movementOf(
    renderedFrames.map(
      (frame) =>
        frame.state?.coordinator?.governor?.viewQualityFraction ??
        frame.state?.governor?.viewQualityFraction ??
        null,
    ),
  );

  const perMember = new Map<string, TraceMember[]>();
  for (const frame of renderedFrames) {
    for (const member of traceMembers(frame)) {
      const id = member.id ?? "";
      const snapshots = perMember.get(id) ?? [];
      snapshots.push(member);
      perMember.set(id, snapshots);
    }
  }
  const members = [...perMember].map(([id, snapshots]) => {
    const seriesOf = (read: (member: TraceMember) => Maybe) =>
      snapshots.map(read);
    const category = snapshots[0]!.kind;
    let adds = 0;
    let removes = 0;
    let priorTiles: number | null = null;
    for (const tiles of seriesOf((member) => member.drawnTiles ?? null)) {
      if (tiles === null || tiles === undefined) continue;
      if (priorTiles !== null) {
        if (tiles > priorTiles) adds += tiles - priorTiles;
        else if (tiles < priorTiles) removes += priorTiles - tiles;
      }
      priorTiles = tiles;
    }
    return {
      id,
      kind: category,
      detail: movementOf(seriesOf(detailKnobOf)),
      allocated: movementOf(
        seriesOf((member) => member.allocation?.qualityFraction ?? null),
      ),
      drawnPoints: movementOf(seriesOf((member) => member.drawnPoints ?? null)),
      tiles: { adds, removes },
    };
  });

  const accumulator = (
    readValue: (layerMember: (typeof members)[number]) => number,
  ) => members.reduce((total, member) => total + readValue(member), 0);
  const detail = {
    read: accumulator((member) => member.detail.read),
    changes: accumulator((member) => member.detail.changes),
    reversals: accumulator((member) => member.detail.reversals),
    increases: accumulator((member) => member.detail.increases),
    decreases: accumulator((member) => member.detail.decreases),
    distinct: accumulator((member) => member.detail.distinct),
    turnover: accumulator((member) => member.detail.turnover),
  };
  const tileAdds = accumulator((member) => member.tiles.adds);
  const tileRemoves = accumulator((member) => member.tiles.removes);

  const adjustments = adjustmentsOf(renderedFrames);
  const moves = adjustments.filter(
    (adjustment) => adjustment.direction !== "none",
  );
  let moveReversals = 0;
  let priorDirection: string | null = null;
  for (const move of moves) {
    if (priorDirection !== null && move.direction !== priorDirection) {
      moveReversals += 1;
    }
    priorDirection = move.direction;
  }
  const causes = new Map<string, number>();
  for (const adjustment of adjustments) {
    causes.set(adjustment.reason, (causes.get(adjustment.reason) ?? 0) + 1);
  }

  return {
    frames: renderedFrames.length,
    spanMs,
    governor,
    members,
    detail,
    tiles: {
      adds: tileAdds,
      removes: tileRemoves,
    },
    held: holdReasonsOf(adjustments),
    governorMoves: {
      count: moves.length,
      reversals: moveReversals,
      emergencyCuts: moves.filter((move) => move.reason === "emergency-cut")
        .length,
      emergencyRestores: moves.filter(
        (move) => move.reason === "emergency-restore",
      ).length,
      reasons: [...causes.entries()].sort((left, right) => right[1] - left[1]),
    },
  };
};

// Brief load spikes may fall between samples.
export const BUSY_LOAD_PER_CORE = 0.5;

export const machineLoadOf = (artifact: {
  machine?: { loadBefore?: LoadMeasurement; loadAfter?: LoadMeasurement };
}) => {
  const samples = [artifact?.machine?.loadBefore, artifact?.machine?.loadAfter];
  const upperBound = (field: "perCore" | "browserProcesses") => {
    const values = samples
      .map((sample) => sample?.[field])
      .filter((item): item is number => Number.isFinite(item));
    return values.length === 0 ? null : Math.max(...values);
  };
  const perCore = upperBound("perCore");
  return {
    perCore,
    browserProcesses: upperBound("browserProcesses"),
    cores:
      samples.find((sample) => Number.isFinite(sample?.cores))?.cores ?? null,
    busy: perCore !== null && perCore > BUSY_LOAD_PER_CORE,
    known: perCore !== null,
  };
};

import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

import {
  churnMetrics,
  machineLoadOf,
  settledDetailOf,
  framesOf,
  integer,
  isMoving,
  longTasksOf,
  markerTimes,
  number,
  percent,
  percentile,
  phaseMetrics,
  table,
  type Column,
  type Trace,
} from "./traceMetrics.ts";

type ReplayOutput = Parameters<typeof machineLoadOf>[0] & {
  schemaVersion: number;
  trace: Trace;
  recording: { name: string };
  config: { name: string };
  repeat: number;
  network: {
    mode: string;
    transferredBytes: number;
    cache?: { hits?: number; misses?: number; fetched?: number };
  };
  fidelity: {
    dispatch: {
      meanLatenessMs: number;
      maxLatenessMs: number;
      lateEvents: number;
    };
    drift?: {
      meanRelativeError?: number;
      meanRelativePathError?: number;
      maxRelativePathError?: number;
    };
  };
};
type ReportRow = { file: string } & ReturnType<typeof analyzeArtifact>;
type CameraMotion = ReturnType<typeof churnMetrics>["detail"];
type Distribution = {
  median: number | null;
  spread: number | null;
  runs: number;
};

// Use run-to-run variation as the baseline.
const acrossTrack = <Item>(
  rowCount: readonly Item[],
  readValue: (currentRow: Item) => number | null,
): Distribution => {
  const items = rowCount
    .map(readValue)
    .filter((item): item is number => Number.isFinite(item));
  if (items.length === 0) return { median: null, spread: null, runs: 0 };
  const sorted = [...items].sort((left, right) => left - right);
  return {
    median: percentile(sorted, 0.5),
    spread: sorted[sorted.length - 1]! - sorted[0]!,
    runs: sorted.length,
  };
};

const includeSpread = (
  summary: Distribution,
  format: (item: number | null) => string,
) =>
  summary.median === null
    ? "n/a"
    : summary.runs < 2
      ? format(summary.median)
      : `${format(summary.median)} ±${format(summary.spread! / 2)}`;

const analyzeArtifact = (artifact: ReplayOutput) => {
  const trace = artifact.trace;
  const frames = framesOf(trace);
  const marks = markerTimes(trace);
  const replayStart = marks.get("replay-start") ?? 0;
  const replayEnd = marks.get("replay-ended") ?? Number.POSITIVE_INFINITY;
  const settledAfter = marks.get("settled-after-replay") ?? null;

  const duringReplay = frames.filter(
    (frame) => frame.atMs >= replayStart && frame.atMs <= replayEnd,
  );
  const moving = duringReplay.filter(isMoving);
  const afterReplay = frames.filter(
    (frame) =>
      frame.atMs > replayEnd &&
      (settledAfter === null || frame.atMs <= settledAfter),
  );
  const settledFrames = frames.filter(
    (frame) => settledAfter !== null && frame.atMs >= settledAfter,
  );
  const settledDetail = settledDetailOf(trace);

  const blockingTasks = longTasksOf(trace);
  const longTaskMs = blockingTasks.reduce(
    (sum, event) => sum + event.durationMs,
    0,
  );

  return {
    name: artifact.recording.name,
    config: artifact.config.name,
    repeat: artifact.repeat,
    renderer: trace.environment.webgpu.renderer,
    softwareRenderer: trace.environment.webgpu.softwareRenderer,
    network: {
      mode: artifact.network.mode,
      transferredMb: artifact.network.transferredBytes / 1e6,
      cacheHits: artifact.network.cache?.hits ?? null,
      cacheMisses: artifact.network.cache?.misses ?? null,
      fetched: artifact.network.cache?.fetched ?? null,
    },
    fidelity: {
      meanLatenessMs: artifact.fidelity.dispatch.meanLatenessMs,
      maxLatenessMs: artifact.fidelity.dispatch.maxLatenessMs,
      lateEvents: artifact.fidelity.dispatch.lateEvents,
      timedDrift: artifact.fidelity.drift?.meanRelativeError ?? null,
      pathDrift: artifact.fidelity.drift?.meanRelativePathError ?? null,
      maxPathDrift: artifact.fidelity.drift?.maxRelativePathError ?? null,
    },
    machine: machineLoadOf(artifact),
    gesture: phaseMetrics(duringReplay),
    motion: phaseMetrics(moving),
    // Measure refinement after motion stops.
    movingChurn: churnMetrics(moving),
    settledChurn: churnMetrics(settledFrames),
    convergence: {
      msAfterGesture:
        !settledDetail.confirmed ||
        settledAfter === null ||
        replayEnd === Number.POSITIVE_INFINITY
          ? null
          : settledAfter - replayEnd,
      framesAfterGesture: afterReplay.length,
    },
    settled: {
      // Settlement can end the trace.
      ...phaseMetrics(settledFrames),
      ...settledDetail,
    },
    longTasks: { count: blockingTasks.length, totalMs: longTaskMs },
  };
};

const COLUMNS: readonly Column<ReportRow>[] = [
  { title: "config", value: (row) => row.config },
  { title: "run", value: (row) => String(row.repeat) },
  {
    title: "settle verified",
    value: (row) => (row.settled.confirmed ? "yes" : "no"),
  },
  { title: "moving fps", value: (row) => number(row.motion.fps) },
  { title: "moving p50 ms", value: (row) => number(row.motion.intervalMs.p50) },
  { title: "moving p95 ms", value: (row) => number(row.motion.intervalMs.p95) },
  { title: "moving gpu p95", value: (row) => number(row.motion.gpuMs.p95) },
  { title: "moving quality", value: (row) => percent(row.motion.quality) },
  { title: "moving pts", value: (row) => integer(row.motion.drawnPoints) },
  { title: "moving tris", value: (row) => integer(row.motion.drawnTriangles) },
  {
    title: "settle ms",
    value: (row) => integer(row.convergence.msAfterGesture),
  },
  { title: "settled pts", value: (row) => integer(row.settled.drawnPoints) },
  {
    title: "settled tris",
    value: (row) => integer(row.settled.drawnTriangles),
  },
  { title: "settled sse", value: (row) => number(row.settled.worstSse) },
  { title: "long tasks", value: (row) => integer(row.longTasks.count) },
  { title: "MB", value: (row) => number(row.network.transferredMb) },
  {
    title: "live req",
    value: (row) => integer(row.network.fetched),
  },
  { title: "path drift", value: (row) => percent(row.fidelity.pathDrift) },
  {
    title: "load/core",
    value: (row) =>
      row.machine.known ? number(row.machine.perCore, 2) : "n/a",
  },
  {
    title: "browsers",
    value: (row) => integer(row.machine.browserProcesses),
  },
];

const observedValues = (
  movement: CameraMotion,
  fieldKey: "changes" | "reversals" | "turnover",
) => (movement.read > 0 ? movement[fieldKey] : null);

const CHURN_COLUMNS: readonly Column<ReportRow>[] = [
  { title: "config", value: (row) => row.config },
  { title: "run", value: (row) => String(row.repeat) },
  {
    title: "moving detail chg",
    value: (row) => integer(observedValues(row.movingChurn.detail, "changes")),
  },
  {
    title: "moving detail rev",
    value: (row) =>
      integer(observedValues(row.movingChurn.detail, "reversals")),
  },
  {
    title: "moving turnover",
    value: (row) => number(observedValues(row.movingChurn.detail, "turnover")),
  },
  {
    title: "gov moves",
    value: (row) => integer(row.movingChurn.governorMoves.count),
  },
  {
    title: "gov rev",
    value: (row) => integer(row.movingChurn.governorMoves.reversals),
  },
  {
    title: "cuts",
    value: (row) => integer(row.movingChurn.governorMoves.emergencyCuts),
  },
  {
    title: "restores",
    value: (row) => integer(row.movingChurn.governorMoves.emergencyRestores),
  },
  {
    title: "held ok/floor",
    value: (row) =>
      `${integer(row.movingChurn.held.withinHysteresis)}/${integer(row.movingChurn.held.clampedAtFloor)}`,
  },
  {
    title: "net tile +/-",
    value: (row) =>
      `${integer(row.movingChurn.tiles.adds)}/${integer(row.movingChurn.tiles.removes)}`,
  },
  {
    title: "settled chg",
    value: (row) => integer(observedValues(row.settledChurn.detail, "changes")),
  },
];

const main = async () => {
  const args = process.argv.slice(2);
  const jsonFlag = args.indexOf("--json");
  const jsonOut = jsonFlag >= 0 ? args[jsonFlag + 1] : null;
  const positional = args.filter(
    (entry, index) =>
      !entry.startsWith("--") && !(jsonFlag >= 0 && index === jsonFlag + 1),
  );
  const directory = resolve(positional[0] ?? "artifacts/replay");

  const files = (await readdir(directory).catch(() => null))
    ?.filter((entry) => entry.endsWith(".json"))
    .sort();
  if (!files?.length) {
    process.stderr.write(`No replay files in ${directory}\n`);
    process.exitCode = 1;
    return;
  }

  const analyses: ReportRow[] = [];
  for (const file of files) {
    const artifact: ReplayOutput = JSON.parse(
      await readFile(resolve(directory, file), "utf8"),
    );
    if (artifact.schemaVersion !== 1) {
      process.stderr.write(`Skipped ${file} (unsupported format)\n`);
      continue;
    }
    analyses.push({ file: basename(file), ...analyzeArtifact(artifact) });
  }

  const byRecording = new Map<string, ReportRow[]>();
  for (const analysis of analyses) {
    const group = byRecording.get(analysis.name) ?? [];
    group.push(analysis);
    byRecording.set(analysis.name, group);
  }

  const paths: string[] = [];
  for (const [name, group] of byRecording) {
    const firstItem = group[0]!;
    paths.push(`## ${name}`);
    paths.push("");
    paths.push(
      `renderer: ${firstItem.renderer}${firstItem.softwareRenderer ? " **(software GPU, timings omitted)**" : ""}  `,
    );
    paths.push(`network: ${firstItem.network.mode}`);
    paths.push("");
    paths.push(table(group, COLUMNS));
    paths.push("");
    paths.push("### Detail changes during motion and at rest");
    paths.push("");
    paths.push(table(group, CHURN_COLUMNS));
    paths.push("");

    const configs = [...new Set(group.map((row) => row.config))];
    if (group.length > configs.length) {
      const summaries = configs.map((config) => {
        const rows = group.filter((row) => row.config === config);
        return {
          config,
          runs: rows.length,
          fps: acrossTrack(rows, (row) => row.motion.fps),
          p95: acrossTrack(rows, (row) => row.motion.intervalMs.p95),
          gpu: acrossTrack(rows, (row) => row.motion.gpuMs.p95),
          quality: acrossTrack(rows, (row) => row.motion.quality),
          points: acrossTrack(rows, (row) => row.motion.drawnPoints),
          triangles: acrossTrack(rows, (row) => row.motion.drawnTriangles),
          settle: acrossTrack(rows, (row) => row.convergence.msAfterGesture),
          turnover: acrossTrack(rows, (row) =>
            observedValues(row.movingChurn.detail, "turnover"),
          ),
          reversals: acrossTrack(rows, (row) =>
            observedValues(row.movingChurn.detail, "reversals"),
          ),
          govMoves: acrossTrack(
            rows,
            (row) => row.movingChurn.governorMoves.count,
          ),
        };
      });
      paths.push("### Median and half-range across runs");
      paths.push("");
      paths.push(
        table(summaries, [
          { title: "config", value: (row) => row.config },
          { title: "runs", value: (row) => String(row.runs) },
          {
            title: "moving fps",
            value: (row) => includeSpread(row.fps, number),
          },
          {
            title: "moving p95 ms",
            value: (row) => includeSpread(row.p95, number),
          },
          {
            title: "moving gpu p95",
            value: (row) => includeSpread(row.gpu, number),
          },
          {
            title: "moving quality",
            value: (row) => includeSpread(row.quality, percent),
          },
          {
            title: "moving pts",
            value: (row) => includeSpread(row.points, integer),
          },
          {
            title: "moving tris",
            value: (row) => includeSpread(row.triangles, integer),
          },
          {
            title: "settle ms",
            value: (row) => includeSpread(row.settle, integer),
          },
          {
            title: "gov moves",
            value: (row) => includeSpread(row.govMoves, integer),
          },
          {
            title: "detail rev",
            value: (row) => includeSpread(row.reversals, integer),
          },
          {
            title: "turnover",
            value: (row) => includeSpread(row.turnover, number),
          },
        ]),
      );
      paths.push("");
    }
    const warn = (
      rows: ReportRow[],
      message: string,
      detail: (row: ReportRow) => string,
    ) => {
      if (!rows.length) return;
      const runs = rows.map(
        (row) => `${row.config}#${row.repeat} (${detail(row)})`,
      );
      paths.push(`> ${message} ${runs.join(", ")}`, "");
    };
    warn(
      group.filter((row) => row.machine.busy),
      "Background activity may skew",
      (row) => `${number(row.machine.perCore, 2)}/core`,
    );
    warn(
      group.filter((row) => (row.fidelity.maxPathDrift ?? 0) > 0.1),
      "Omit runs that left the recorded route.",
      (row) => percent(row.fidelity.maxPathDrift),
    );
    warn(
      group.filter((row) => row.fidelity.maxLatenessMs > 50),
      "Delayed input extended the render window in",
      (row) => `up to ${number(row.fidelity.maxLatenessMs)} ms`,
    );
  }

  process.stdout.write(`${paths.join("\n")}\n`);
  if (jsonOut) {
    await writeFile(
      resolve(jsonOut),
      `${JSON.stringify(analyses, null, 2)}\n`,
      "utf8",
    );
    process.stderr.write(`wrote ${resolve(jsonOut)}\n`);
  }
};

await main();

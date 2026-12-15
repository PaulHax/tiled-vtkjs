import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

import {
  contaminationCounts,
  detailOf,
  framesOf,
  integer,
  isMoving,
  longTasksOf,
  markerTimes,
  number,
  percent,
  phaseMetrics,
  qualityOf,
  table,
  type Column,
  type Trace,
} from "./traceMetrics.ts";

type Summary = ReturnType<typeof analyze>;
type PhaseSample = { phase: string; metrics: ReturnType<typeof phaseMetrics> };

const analyze = (trace: Trace, caption: string) => {
  const frames = framesOf(trace);
  const moving = frames.filter(isMoving);
  const still = frames.filter((frame) => !isMoving(frame));
  const marks = markerTimes(trace);
  const qualities = frames.map(qualityOf).filter((value) => value !== null);
  const blockingTasks = longTasksOf(trace);

  return {
    label: caption,
    renderer: trace.environment.webgpu.renderer,
    softwareRenderer: trace.environment.webgpu.softwareRenderer,
    viewport: trace.environment.viewport,
    stopped: trace.stoppedAt !== null,
    durationMs: trace.summary.durationMs,
    markers: [...marks.keys()],
    all: phaseMetrics(frames),
    moving: phaseMetrics(moving),
    still: phaseMetrics(still),
    movingShare: frames.length === 0 ? null : moving.length / frames.length,
    quality: {
      min: qualities.length === 0 ? null : Math.min(...qualities),
      max: qualities.length === 0 ? null : Math.max(...qualities),
      everReduced: qualities.some((value) => value < 1),
    },
    finalDetail: detailOf(frames[frames.length - 1] ?? { state: {} }),
    longTasks: {
      count: trace.summary.longTasks,
      totalMs: blockingTasks.reduce((sum, event) => sum + event.durationMs, 0),
      worstMs: blockingTasks.reduce(
        (maxError, evt) => Math.max(maxError, evt.durationMs),
        0,
      ),
    },
    contamination: contaminationCounts(frames).slice(0, 8),
    frames: frames.length,
    cleanFrames: trace.summary.cleanFrames,
    gpuValidFrames: frames.filter((frame) => frame.gpuStatus === "valid")
      .length,
  };
};

const tracePhases: readonly Column<PhaseSample>[] = [
  { title: "phase", value: (row) => row.phase },
  { title: "frames", value: (row) => integer(row.metrics.frames) },
  { title: "fps", value: (row) => number(row.metrics.fps) },
  { title: "p50 ms", value: (row) => number(row.metrics.intervalMs.p50) },
  { title: "p95 ms", value: (row) => number(row.metrics.intervalMs.p95) },
  { title: "p99 ms", value: (row) => number(row.metrics.intervalMs.p99) },
  { title: "cpu p50", value: (row) => number(row.metrics.cpuMs.p50) },
  { title: "cpu p95", value: (row) => number(row.metrics.cpuMs.p95) },
  { title: "gpu p50", value: (row) => number(row.metrics.gpuMs.p50) },
  { title: "gpu p95", value: (row) => number(row.metrics.gpuMs.p95) },
  { title: "points", value: (row) => integer(row.metrics.drawnPoints) },
  { title: "triangles", value: (row) => integer(row.metrics.drawnTriangles) },
  { title: "quality", value: (row) => percent(row.metrics.quality) },
  { title: "clean", value: (row) => percent(row.metrics.cleanShare) },
];

const report = (analysis: Summary) => {
  const paths: string[] = [];
  paths.push(`## ${analysis.label}`);
  paths.push("");
  paths.push(
    `renderer: ${analysis.renderer}${
      analysis.softwareRenderer ? " **(software GPU, timings omitted)**" : ""
    }  `,
  );
  paths.push(
    `Canvas ${analysis.viewport.widthCssPx}×${analysis.viewport.heightCssPx} CSS px ` +
      `at ${analysis.viewport.devicePixelRatio.toFixed(2)} device pixels per CSS pixel ` +
      `(${Math.round(
        analysis.viewport.widthCssPx *
          analysis.viewport.devicePixelRatio *
          analysis.viewport.heightCssPx *
          analysis.viewport.devicePixelRatio,
      ).toLocaleString("en-US")} device px)  `,
  );
  paths.push(
    `${integer(analysis.frames)} frames over ${number(
      analysis.durationMs / 1000,
    )} s · ${percent(analysis.movingShare)} interactive frames · ` +
      `${integer(analysis.gpuValidFrames)} GPU samples`,
  );
  if (!analysis.stopped) {
    paths.push("");
    paths.push("> Partial trace. Capture was still running at download.");
  }
  paths.push("");
  paths.push(
    table(
      [
        { phase: "all", metrics: analysis.all },
        { phase: "interaction", metrics: analysis.moving },
        { phase: "stationary", metrics: analysis.still },
      ],
      tracePhases,
    ),
  );
  paths.push("");
  paths.push(
    `quality fraction: ${number(analysis.quality.min, 3)} – ${number(
      analysis.quality.max,
      3,
    )}${analysis.quality.everReduced ? "" : " **(no quality reductions)**"}`,
  );
  paths.push(
    `long tasks: ${integer(analysis.longTasks.count)}, ` +
      `${integer(analysis.longTasks.totalMs)} ms total, ` +
      `worst ${integer(analysis.longTasks.worstMs)} ms`,
  );
  paths.push("");
  paths.push(
    `Frames outside steady state ${percent(
      1 - analysis.cleanFrames / Math.max(1, analysis.frames),
    )}`,
  );
  paths.push("");
  paths.push("| Activity | Frames |");
  paths.push("| --- | --- |");
  for (const [reason, count] of analysis.contamination) {
    paths.push(`| ${reason} | ${integer(count)} |`);
  }
  paths.push("");
  return paths.join("\n");
};

const main = async () => {
  const args = process.argv.slice(2);
  const jsonFlag = args.indexOf("--json");
  const jsonOut = jsonFlag >= 0 ? args[jsonFlag + 1] : null;
  const files = args.filter(
    (entry, index) =>
      !entry.startsWith("--") && !(jsonFlag >= 0 && index === jsonFlag + 1),
  );
  if (files.length === 0) {
    process.stderr.write("usage: analyzeTrace.ts <trace.json...>\n");
    process.exitCode = 1;
    return;
  }

  const analyses: Summary[] = [];
  for (const file of files) {
    const eventTrace: Trace = JSON.parse(await readFile(resolve(file), "utf8"));
    if (eventTrace.schemaVersion !== 1) {
      process.stderr.write(`skipping ${file}: unknown trace version\n`);
      continue;
    }
    analyses.push(analyze(eventTrace, basename(file, ".json")));
  }

  process.stdout.write(`${analyses.map(report).join("\n")}\n`);
  if (jsonOut) {
    await writeFile(
      resolve(jsonOut),
      `${JSON.stringify(analyses, null, 2)}\n`,
      "utf8",
    );
  }
};

await main();

/** Observe scene submissions and work without changing the frame loop. */
import {
  captureTelemetryEnvironment,
  createTelemetryRecorder,
  type TelemetryEnvironment,
  type TelemetryRecorder,
  type TelemetrySummary,
  type TelemetryTrace,
} from "./telemetryRecorder";
import type { MemberStats } from "../scene/diagnostics";
import { cameraPose, type SceneHandle } from "./sceneHandle";

export type SceneMemberSnapshot = {
  readonly id: string;
  readonly label: string;
  readonly stats: MemberStats;
};

export type SceneTelemetry = {
  start(): void;
  stop(): void;
  clear(): void;
  isActive(): boolean;
  mark(label: string): void;
  environment(): TelemetryEnvironment;
  summary(): TelemetrySummary;
  trace(): TelemetryTrace;
  download(filename?: string): void;
  /** Record a labelled state snapshot, for a load or a setting change. */
  note(reason: string): void;
};

/**
 * Why this presentation cannot describe steady-state cost.
 *
 * A frame drawn while tiles were decoding, uploading, or being swapped into
 * the renderer measures that work, not the cost of the view. The work labels identify the concurrent activity.
 */
const contaminationOf = (members: readonly SceneMemberSnapshot[]): string[] => {
  if (members.length === 0) return ["no-members"];
  const reasons: string[] = [];
  for (const { id, stats } of members) {
    if (stats.kind === "points") {
      if (stats.loadPending > 0) reasons.push(id + ":points");
    } else {
      if (stats.sourceState === "loading") reasons.push(id + ":source");
      if (stats.pending > 0) reasons.push(id + ":tiles");
    }
  }
  return reasons;
};

/**
 * The per-member numbers a frame is worth storing with.
 *
 * The full member stats carry per-tile entry lists, which at one snapshot per
 * frame would dominate a trace and describe queue membership rather than what
 * was drawn. What survives is what an analysis compares across runs: the
 * detail delivered, the memory it took, and the work still owed.
 */
const memberSnapshot = (
  member: SceneMemberSnapshot,
): Record<string, unknown> => {
  const { id, label, stats } = member;
  if (stats.kind === "points") {
    return {
      id,
      label,
      kind: stats.kind,
      drawnTiles: stats.renderer.drawnTileIds.length,
      drawnPoints: stats.renderer.drawnPoints,
      gpuResidentBytes: stats.residentBytes,
      pointBudget: stats.pointBudget,
      loadPending: stats.loadPending,
    };
  }
  return {
    id,
    label,
    kind: stats.kind,
    sourceState: stats.sourceState,
    maximumScreenSpaceErrorPx: stats.maximumScreenSpaceErrorPx,
    selectedTiles: stats.selectedTiles,
    requestedTiles: stats.requestedTiles,
    drawnTiles: stats.renderer.drawnTiles,
    drawnTriangles: stats.renderer.drawnTriangles,
    drawnSplats: stats.renderer.drawnSplats,
    gpuResidentBytes: stats.renderer.residentBytes,
    pending: stats.pending,
    errorCount: stats.errorCount,
  };
};

export const createSceneTelemetry = (options: {
  readonly view: SceneHandle["view"];
  /** Every member currently in the scene, in panel order. */
  readonly members: () => readonly SceneMemberSnapshot[];
  /** Page-level settings worth carrying into the trace. */
  readonly settings?: () => Record<string, unknown>;
}): SceneTelemetry => {
  const { view } = options;
  const environment = (): TelemetryEnvironment =>
    captureTelemetryEnvironment(view.host.device()?.adapterInfo);
  const recorder: TelemetryRecorder = createTelemetryRecorder({ environment });
  let stopObserving: (() => void) | undefined;
  let presentedAt: number | undefined;
  const state = (): unknown => {
    const camera = view.camera();
    return {
      coordinator: view.host.diagnostics(),
      camera: cameraPose(camera),
      devicePixelRatio: camera.devicePixelRatio,
      rendererName: view.rendererName(),
      settings: options.settings?.() ?? {},
      members: options.members().map(memberSnapshot),
    };
  };

  return {
    start() {
      if (recorder.isActive()) return;
      recorder.start();
      presentedAt = undefined;
      stopObserving = view.onFrame((_camera, report) => {
        const now = performance.now();
        const vtkCpuMs = report.cpuPrepareMs + report.cpuSubmitMs;
        const interval = presentedAt === undefined ? null : now - presentedAt;
        presentedAt = now;
        recorder.recordFrame({
          presentedAtMs: now,
          rafIntervalMs: interval ?? vtkCpuMs,
          vtkCpuMs,
          governorFrameMs: interval ?? vtkCpuMs,
          gpuPending: false,
          reportedToGovernor: false,
          capacitySampleEligible: false,
          capacitySamplePending: false,
          contamination: contaminationOf(options.members()),
          state: state(),
        });
      });
      recorder.recordState("recording-started", state());
      view.scheduleRender();
    },
    stop() {
      if (!recorder.isActive()) return;
      recorder.recordState("recording-stopped", state());
      stopObserving?.();
      stopObserving = undefined;
      recorder.stop();
    },
    clear() {
      recorder.clear();
      presentedAt = undefined;
      if (recorder.isActive())
        recorder.recordState("recording-cleared", state());
    },
    isActive: () => recorder.isActive(),
    mark(label) {
      const normalized = label.trim().slice(0, 128);
      if (normalized.length === 0 || !recorder.isActive()) return;
      recorder.recordState(`marker:${normalized}`, state());
    },
    note(reason) {
      if (!recorder.isActive()) return;
      recorder.recordState(reason, state());
    },
    environment: () => recorder.summary().environment,
    summary: () => recorder.summary(),
    trace: () => recorder.trace(),
    download: (filename) => recorder.download(filename),
  };
};

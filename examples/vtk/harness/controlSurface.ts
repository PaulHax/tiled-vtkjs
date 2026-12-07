/**
 * The automation surface a benchmark drives the page through.
 *
 * Every setting is applied through the control a hand would use, so a swept
 * configuration and a clicked one take the same path through the page. A
 * benchmark that wrote to a member's config directly would measure a code path
 * no user reaches, and would keep passing after the control that reaches it
 * broke.
 */

import type { SceneTelemetry } from "./telemetry";
import {
  cameraPose,
  type HarnessDataset,
  type SceneHandle,
} from "./sceneHandle";
import type { Vec3 } from "../../../src/webgpu";

const required = <T>(
  dataset: HarnessDataset,
  control: T | undefined,
  kind: string,
): T => {
  if (control === undefined) {
    throw new Error(`${dataset.id} is not a ${kind} dataset`);
  }
  return control;
};

export const createControlSurface = (
  handle: SceneHandle,
  telemetry: SceneTelemetry,
) => {
  const { view } = handle;

  const datasetById = (id: string): HarnessDataset => {
    const found = handle.datasets().find((candidate) => candidate.id === id);
    if (!found) throw new Error(`no dataset ${id} in this scene`);
    return found;
  };

  return {
    preset: handle.preset,
    benchmarkCamera: handle.benchmarkCamera,
    datasets: () =>
      handle.datasets().map(({ id, kind, label }) => ({ id, kind, label })),
    /** Coordinator and per-member numbers, as the diagnostics panel reads them. */
    stats: () => ({
      coordinator: view.host.diagnostics(),
      memory: handle.memoryStats?.(),
      gaussian: handle.gaussianStats?.(),
      members: handle.datasets().map((dataset) => ({
        id: dataset.id,
        kind: dataset.kind,
        label: dataset.label,
        stats: dataset.stats(),
      })),
      lastFrameMs: view.lastFrameMs(),
      paints: view.paintCount(),
      loading: handle.loading(),
      error: handle.error(),
    }),
    /**
     * What each dataset is busy with. Convergence is every dataset settled
     * with nothing loading — the same condition the page's own activity light
     * shows, rather than a second definition beside it.
     */
    activity: () => ({
      loading: handle.loading(),
      datasets: handle.datasets().map((dataset) => ({
        id: dataset.id,
        ...dataset.activity(),
      })),
    }),
    viewport: () => ({
      width: handle.viewer.clientWidth,
      height: handle.viewer.clientHeight,
    }),
    camera: {
      read: () => cameraPose(view.camera()),
      place: (next: {
        position?: readonly number[];
        focalPoint?: readonly number[];
        viewUp?: readonly number[];
      }) => {
        const current = cameraPose(view.camera());
        const vec = (
          value: readonly number[] | undefined,
          fallback: Vec3,
        ): Vec3 => {
          if (!value) return fallback;
          if (value.length !== 3 || !value.every(Number.isFinite))
            throw new RangeError(
              "A camera vector must have three finite components",
            );
          return [value[0]!, value[1]!, value[2]!];
        };
        view.setCamera(
          vec(next.position, current.position),
          vec(next.focalPoint, current.focalPoint),
          vec(next.viewUp, current.viewUp),
        );
      },
      reset: () => handle.resetCamera(),
    },
    settings: {
      read: () => handle.qualityTargets(),
      setQualityTargets: (targets: {
        interactionTargetMs?: number;
        stationaryTargetMs?: number;
      }) => handle.setQualityTargets(targets),
      setVisible: (id: string, visible: boolean) =>
        datasetById(id).controls.setVisible(visible),
      setScreenSpaceErrorPx: (id: string, px: number) => {
        const dataset = datasetById(id);
        required(
          dataset,
          dataset.controls.setScreenSpaceErrorPx,
          "3D Tiles",
        )(px);
      },
      setBudgetMode: (id: string, mode: "adaptive" | "fixed") => {
        const dataset = datasetById(id);
        required(dataset, dataset.controls.setBudgetMode, "point-cloud")(mode);
      },
      setFixedPointBudget: (id: string, points: number) => {
        const dataset = datasetById(id);
        required(
          dataset,
          dataset.controls.setFixedPointBudget,
          "point-cloud",
        )(points);
      },
      setMaximumPoints: (id: string, points: number | null) => {
        const dataset = datasetById(id);
        required(
          dataset,
          dataset.controls.setMaximumPoints,
          "point-cloud",
        )(points);
      },
      setPointSize: (id: string, mode: "auto" | "fixed", value: number) => {
        const dataset = datasetById(id);
        required(
          dataset,
          dataset.controls.setPointSize,
          "point-cloud",
        )(mode, value);
      },
    },
    telemetry: {
      start: () => telemetry.start(),
      stop: () => telemetry.stop(),
      clear: () => telemetry.clear(),
      isActive: () => telemetry.isActive(),
      mark: (label: string) => telemetry.mark(label),
      environment: () => telemetry.environment(),
      summary: () => telemetry.summary(),
      trace: () => telemetry.trace(),
      download: () => telemetry.download(),
      gpuTimingSupported: () => false,
    },
    render: view.scheduleRender,
    needsFrame: view.renderPending,
  };
};

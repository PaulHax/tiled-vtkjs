import type { MemberStats } from "../scene/diagnostics";
import type { SceneCamera, Vec3 } from "../../../src/webgpu";
import type { createExplorerBasemap } from "../scene/explorerBasemap";

/** How a dataset reports what it is busy with, in the panel's own words. */
export type HarnessActivity = {
  readonly state: string;
  readonly label: string;
  readonly detail: string;
};

/**
 * The controls a benchmark may move, written as the optional set they are: a
 * point cloud has no screen-space error and a mesh has no point budget. The
 * harness turns a missing one into a named error rather than a silent no-op,
 * because a configuration sweep that quietly skipped a setting would report
 * the baseline twice.
 */
export type HarnessDatasetControls = {
  setVisible(visible: boolean): void;
  setScreenSpaceErrorPx?(px: number): void;
  setFixedPointBudget?(points: number): void;
  setPointSize?(mode: "auto" | "fixed", value: number): void;
};

export type HarnessDataset = {
  readonly id: string;
  readonly kind: "points" | "tiles";
  readonly label: string;
  readonly controls: HarnessDatasetControls;
  stats(): MemberStats;
  activity(): HarnessActivity;
};

export type SceneHandle = {
  /** Names the page shape a trace came from, so two are never averaged. */
  readonly preset: string;
  readonly view: Awaited<ReturnType<typeof createExplorerBasemap>>;
  readonly benchmarkCamera?: boolean;
  cacheStats?: () => { readonly bytes: number; readonly maxBytes: number };
  /** The element a gesture is aimed at; recorded coordinates are relative to it. */
  readonly viewer: HTMLElement;
  datasets(): readonly HarnessDataset[];
  /** Datasets still loading. Zero, with every dataset settled, is converged. */
  loading(): number;
  error(): string | null;
  /** Frame the whole scene, as the page's own reset control does. */
  resetCamera(): void;
};

export const cameraPose = (camera: SceneCamera) => {
  const [x, y, z] = camera.eye;
  const [dx, dy, dz] = camera.forward;
  const distance = camera.focusDistance ?? 1;
  return {
    position: camera.eye,
    focalPoint: [
      x + dx * distance,
      y + dy * distance,
      z + dz * distance,
    ] as Vec3,
    viewUp: camera.up,
    viewAngle:
      (2 *
        Math.atan(camera.projection.viewport[3] / (2 * camera.projection.fy)) *
        180) /
      Math.PI,
    parallelScale: 1,
    parallelProjection: false,
  };
};

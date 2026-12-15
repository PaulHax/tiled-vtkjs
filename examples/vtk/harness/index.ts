/** Collect measurements outside the render loop. */

import { createControlSurface } from "./controlSurface";
import { installRecorderOverlay, recordingRequested } from "./captureOverlay";
import { createInputRecorder, type InputRecorder } from "./inputRecorder";
import { cameraPose, type SceneHandle } from "./sceneHandle";
import { createSceneTelemetry } from "./telemetry";

export type { SceneHandle } from "./sceneHandle";
export type {
  HarnessActivity,
  HarnessDataset,
  HarnessDatasetControls,
} from "./sceneHandle";

const telemetryAutostart = (): boolean =>
  new URLSearchParams(window.location.search).get("telemetry") === "1";

export const attachHarness = (handle: SceneHandle): void => {
  const recorder: InputRecorder = createInputRecorder({
    viewer: handle.viewer,
    pose: () => cameraPose(handle.view.camera()),
    environment: () => telemetry.environment(),
  });

  const telemetry = createSceneTelemetry({
    view: handle.view,
    members: () =>
      handle.datasets().map((dataset) => ({
        id: dataset.id,
        label: dataset.label,
        stats: dataset.stats(),
      })),
    settings: () => ({ preset: handle.preset }),
  });

  if (recordingRequested()) {
    installRecorderOverlay(recorder, { telemetry });
  }
  if (telemetryAutostart()) telemetry.start();

  Object.assign(window, {
    pointCloudRecorder: recorder,
    pointCloudScene: createControlSurface(handle, telemetry),
  });
  handle.viewer.dataset.harnessReady = "";
};

import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createCopcWorkerTileSource,
  type PointPresentation,
} from "tiled-vtkjs/points";
import { sceneFrameAt } from "tiled-vtkjs/scene";
import {
  createFrameLoop,
  createSceneHost,
  lookAt,
  type SceneCamera,
  type Vec3,
} from "tiled-vtkjs/webgpu";
import { addPagedPointCloud } from "../../../src/points/webgpu/pointScene";
import type { SceneExtent } from "../../../src/core/sceneNavigation";
import { installGlobeNavigation } from "../../../src/scene/navigation";
import {
  captureTelemetryEnvironment,
  createTelemetryRecorder,
} from "../harness/telemetryRecorder";
import { createInputRecorder } from "../harness/inputRecorder";
import {
  installRecorderOverlay,
  recordingRequested,
} from "../harness/captureOverlay";
import { createFrameRateMonitor } from "../scene/frameRate";
import {
  HOSTED_POINT_CLOUDS,
  installExampleSceneSelect,
} from "../scene/exampleScenes";

const get = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const viewer = get("viewer");
const status = get<HTMLOutputElement>("message");
const url = get<HTMLInputElement>("cloud-url");
const upload = get<HTMLInputElement>("cloud-file");
const mode = get<HTMLSelectElement>("point-size-mode");
const diameter = get<HTMLInputElement>("point-size");
const budget = get<HTMLInputElement>("point-budget");
const projection = get<HTMLSelectElement>("projection");
const diagnostics = get("stats");
const telemetryStatus = get<HTMLOutputElement>("telemetry-status");
const toggleTelemetry = get<HTMLButtonElement>("telemetry-toggle");
const download = get<HTMLButtonElement>("telemetry-download");
const clear = get<HTMLButtonElement>("telemetry-clear");
const assets = decodeAssets({ base: window.location.origin + "/" });
const frame = sceneFrameAt({ lon: 0, lat: 0, height: 0 });
const viewport = () =>
  [Math.max(1, viewer.clientWidth), Math.max(1, viewer.clientHeight)] as const;
const fov = (38 * Math.PI) / 180;
const start = lookAt([0, -10, 10], [0, 0, 0], [0, 0, 1], {
  viewportCssPx: viewport(),
  verticalFov: fov,
  devicePixelRatio: window.devicePixelRatio,
});
let member: ReturnType<typeof addPagedPointCloud> | undefined;
let pending: AbortController | undefined;
let extent: SceneExtent | undefined;
let loadId = 0;
let moving = false;
let drawnCamera = start;
let pauseObserver: (() => void) | undefined;
const schedule = () => loop.invalidate();
const showError = (error: unknown) => {
  status.value = error instanceof Error ? error.message : String(error);
  status.classList.add("error");
};
const presentations = new Set<
  (timestamp: number, interval?: number | null) => void
>();
const host = createSceneHost({
  container: viewer,
  background: [0.035, 0.055, 0.075],
  scheduleRender: schedule,
  onFrameCadence(time, interval) {
    for (const notify of presentations) notify(time, interval);
  },
});
const motion = installGlobeNavigation({
  container: viewer,
  frame,
  surface: () => undefined,
  camera: start,
  pickAsset(view, x, y) {
    const hit = member?.pick(asDisplayed(view), x, y);
    return hit?.status === "hit" ? hit.scenePoint : undefined;
  },
  schedulePaint: schedule,
  beginInteraction() {
    moving = true;
    host.beginInteraction();
  },
  endInteraction() {
    moving = false;
    host.endInteraction();
  },
});
const asDisplayed = (view: SceneCamera): SceneCamera => {
  if (projection.value !== "orthographic") return view;
  const distance = view.focusDistance ?? 10;
  const target = view.eye.map(
    (value, i) => value + view.forward[i]!,
  ) as unknown as Vec3;
  return lookAt(view.eye, target, view.up, {
    viewportCssPx: view.viewportCssPx,
    devicePixelRatio: view.devicePixelRatio,
    orthographic: {
      parallelScale: distance * Math.tan(fov / 2),
      far: distance + 4 * (extent?.radius ?? 10),
    },
  });
};
const loop = createFrameLoop({
  host,
  keepAlive: () => moving || motion.animating(),
  beforeRender(timestamp) {
    motion.advance(timestamp);
    drawnCamera = asDisplayed(motion.camera());
    host.setCamera(drawnCamera);
  },
  afterRender(report) {
    const stats = member?.stats();
    const count = stats?.renderer.drawnPoints ?? 0;
    if (stats) {
      diagnostics.textContent = count.toLocaleString() + " drawn points";
      if (count > 0 && !status.classList.contains("error"))
        status.value = "Point cloud ready";
    }
    const now = performance.now();
    if (!telemetry.isActive()) return;
    const duration = report.cpuPrepareMs + report.cpuSubmitMs;
    const interval = lastPaint === undefined ? duration : now - lastPaint;
    lastPaint = now;
    telemetry.recordFrame({
      presentedAtMs: now,
      rafIntervalMs: interval,
      vtkCpuMs: duration,
      governorFrameMs: interval,
      reportedToGovernor: false,
      contamination:
        stats?.loadPending || report.uploadsPending ? ["streaming"] : [],
      state: stats,
    });
    updateTelemetry();
  },
  onError: showError,
});
await host.ready().catch((error: unknown) => {
  showError(error);
  throw error;
});
const resize = new ResizeObserver(() => {
  motion.resizePerspective(viewport(), window.devicePixelRatio);
  schedule();
});
resize.observe(viewer);
const frameRate = createFrameRateMonitor(
  {
    onPresentation(listener) {
      presentations.add(listener);
    },
    renderPending: () => loop.stats().running,
  },
  get("frame-rate"),
);
const environment = () =>
  captureTelemetryEnvironment(host.device()?.adapterInfo);
const telemetry = createTelemetryRecorder({ environment });
let lastPaint: number | undefined;
const updateTelemetry = () => {
  const summary = telemetry.summary();
  toggleTelemetry.textContent = summary.active ? "Stop" : "Start";
  download.disabled = summary.frames === 0;
  clear.disabled = summary.events === 0;
  telemetryStatus.value =
    (summary.active ? "Recording" : "Off") +
    " · " +
    (environment().webgpu.renderer ?? "WebGPU") +
    " · " +
    summary.frames +
    " frames";
};
toggleTelemetry.onclick = () => {
  if (telemetry.isActive()) telemetry.stop();
  else {
    lastPaint = undefined;
    telemetry.start();
    schedule();
  }
  updateTelemetry();
};
download.onclick = () => telemetry.download();
clear.onclick = () => {
  telemetry.clear();
  updateTelemetry();
};
if (recordingRequested()) {
  const recorder = createInputRecorder({
    viewer,
    environment,
    pose: () => ({
      position: drawnCamera.eye,
      focalPoint: drawnCamera.eye.map(
        (value, i) =>
          value + drawnCamera.forward[i]! * (drawnCamera.focusDistance ?? 1),
      ) as unknown as Vec3,
      viewUp: drawnCamera.up,
      viewAngle: (fov * 180) / Math.PI,
      parallelProjection: drawnCamera.far !== undefined,
      parallelScale:
        drawnCamera.viewportCssPx[1] / (2 * drawnCamera.projection.fy),
    }),
  });
  const overlay = installRecorderOverlay(recorder, { telemetry });
  pauseObserver = () => {
    recorder.stop();
    overlay.remove();
  };
}

let fixedSize = 2;
let autoScale = 0.5;
const applySize = () => {
  const fixed = mode.value === "fixed";
  const value = Number(diameter.value);
  if (fixed) fixedSize = value;
  else autoScale = value;
  const size: PointPresentation = fixed
    ? { mode: "fixed", diameterCssPx: fixedSize }
    : {
        mode: "auto",
        userScale: autoScale,
        minDiameterCssPx: 0.25,
        maxDiameterCssPx: 9,
      };
  const output = get<HTMLOutputElement>("point-size-value");
  output.value = value.toFixed(2) + (fixed ? " px" : "×");
  member?.setPresentation(size);
};
const applyBudget = () =>
  member?.setPointBudget(Math.max(1, Number(budget.value) || 2_000_000));
mode.onchange = () => {
  const fixed = mode.value === "fixed";
  diameter.min = "0.25";
  diameter.max = fixed ? "8" : "2";
  diameter.step = fixed ? "0.25" : "0.05";
  diameter.value = String(fixed ? fixedSize : autoScale);
  get("point-size-label").textContent = fixed ? "Size (CSS px)" : "Scale";
  applySize();
};
diameter.oninput = applySize;
budget.onchange = applyBudget;
projection.onchange = schedule;
get("reset-view").onclick = () => {
  if (extent) motion.fit(extent, false);
};
const open = async (source: string | File) => {
  pending?.abort();
  const operation = new AbortController();
  pending = operation;
  status.classList.remove("error");
  status.value = "Opening point cloud…";
  try {
    const opened = await createCopcWorkerTileSource({
      source,
      signal: operation.signal,
      createWorker: () =>
        new Worker(new URL("../copc.worker.ts", import.meta.url), {
          type: "module",
        }),
      lazPerfWasmUrl: assets.lazPerfWasm,
    });
    if (operation.signal.aborted) {
      opened.dispose?.();
      return;
    }
    member?.release();
    member = addPagedPointCloud(host, {
      id: "point-" + loadId++,
      source: opened,
      onError: showError,
    });
    applyBudget();
    applySize();
    const bounds = opened.metadata().bounds;
    if (bounds) {
      const center = bounds.min.map(
        (low, i) => (low + bounds.max[i]!) / 2,
      ) as unknown as Vec3;
      extent = {
        center,
        radius: Math.max(
          1e-6,
          Math.hypot(...bounds.max.map((high, i) => high - bounds.min[i]!)) / 2,
        ),
      };
      motion.fit(extent, false);
    }
    schedule();
  } catch (error) {
    if (!operation.signal.aborted) showError(error);
  }
};
const params = new URLSearchParams(window.location.search);
const initial =
  params.get("url") ?? params.get("cloud") ?? HOSTED_POINT_CLOUDS[0]!.url;
url.value = initial;
const preset = installExampleSceneSelect(
  get<HTMLSelectElement>("cloud-preset"),
  {
    kind: "points",
    currentValue: initial,
    onSelect(value) {
      url.value = value;
      void open(value);
    },
  },
);
get("load-url").onclick = () => {
  const value = url.value.trim();
  if (value) {
    preset.setCurrent({ kind: "points", value });
    void open(value);
  }
};
upload.onchange = () => {
  const file = upload.files?.[0];
  if (file) {
    preset.setCurrent({ kind: "points", value: "" });
    void open(file);
  }
};
mode.dispatchEvent(new Event("change"));
if (params.has("telemetry")) telemetry.start();
updateTelemetry();
void open(initial);
window.addEventListener(
  "pagehide",
  () => {
    pending?.abort();
    pauseObserver?.();
    resize.disconnect();
    frameRate.dispose();
    telemetry.dispose();
    motion.dispose();
    loop.dispose();
    host.dispose();
  },
  { once: true },
);

/** Instrumented COPC streaming and recording controls. */
import { createInteractiveView } from "../webgpu/interactiveView";
import type vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";

import type { CameraView } from "../../../src";
import { createMotionSignal } from "../../../src/core/motionSignal";
import { sameCameraView } from "../../../src/core/camera";
import {
  ROOT_KEY,
  createCopcWorkerTileSource,
  createLodController,
  keyToString,
  type LodController,
  type PointPresentation,
  type TileSource,
} from "../../../src/points";
import {
  createRendererAdapter,
  type RendererAdapter,
} from "../../../src/points/vtk";
import { WORLD_UP, installCameraControls } from "../cameraControls";
import {
  captureTelemetryEnvironment,
  createTelemetryRecorder,
  type TelemetryEnvironment,
  type TelemetryRecorder,
  type TelemetryTrace,
} from "../harness/telemetryRecorder";
import {
  HOSTED_POINT_CLOUDS,
  installExampleSceneSelect,
} from "../scene/exampleScenes";
import {
  installRecorderOverlay,
  recordingRequested,
} from "../harness/captureOverlay";
import {
  createInputRecorder,
  type InputRecorder,
} from "../harness/inputRecorder";

const element = <T extends Element>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`The example page is missing ${selector}`);
  return found;
};

const viewer = element<HTMLElement>("#viewer");
const sceneSelect = element<HTMLSelectElement>("#cloud-preset");
const fileInput = element<HTMLInputElement>("#cloud-file");
const urlInput = element<HTMLInputElement>("#cloud-url");
const loadUrlButton = element<HTMLButtonElement>("#load-url");
const projectionSelect = element<HTMLSelectElement>("#projection");
const pointSizeModeSelect = element<HTMLSelectElement>("#point-size-mode");
const pointSizeInput = element<HTMLInputElement>("#point-size");
const pointSizeLabel = element<HTMLLabelElement>("#point-size-label");
const pointSizeValue = element<HTMLOutputElement>("#point-size-value");
const pointBudgetInput = element<HTMLInputElement>("#point-budget");
const resetViewButton = element<HTMLButtonElement>("#reset-view");
const message = element<HTMLOutputElement>("#message");
const stats = element<HTMLElement>("#stats");
const frameRateChart = element<SVGSVGElement>("#frame-rate-chart");
const frameRateArea = element<SVGPathElement>("#frame-rate-area");
const frameRateLine = element<SVGPolylineElement>("#frame-rate-line");
const frameRateLatest = element<SVGCircleElement>("#frame-rate-latest");
const frameRateValue = element<HTMLOutputElement>("#frame-rate-value");
const frameRateFilteredValue = element<HTMLOutputElement>(
  "#frame-rate-filtered-value",
);
const telemetryStatus = element<HTMLOutputElement>("#telemetry-status");
const telemetryToggle = element<HTMLButtonElement>("#telemetry-toggle");
const telemetryDownload = element<HTMLButtonElement>("#telemetry-download");
const telemetryClear = element<HTMLButtonElement>("#telemetry-clear");

const {
  renderer,
  interactor,
  view: gpuView,
} = await createInteractiveView(viewer, message);
const camera = renderer.getActiveCamera();

/** Where loading the current cloud framed it, so the view can go back. */
let framing: {
  center: number[];
  radius: number;
  bounds: [number, number, number, number, number, number];
} | null = null;

const interactorStyle = installCameraControls({
  interactor,
  renderer,
  viewer,
  canvas: () => gpuView.getCanvas(),
  sceneRadius: () => framing?.radius ?? null,
});

/** The panel is an instrument, so it repaints on its own slower clock. */
const DIAGNOSTICS_INTERVAL_MS = 100;

type PointSizeMode = "fixed" | "auto";
type Projection = "perspective" | "orthographic";

let controller: LodController | null = null;
let adapter: RendererAdapter | null = null;
let loadedSource: TileSource | null = null;
let loadedName = "";
let loadedPointCount = 0;
let frameQueued = false;
let frameStartedAt: number | null = null;
let lastFrameMs = 0;
/**
 * The scale the host wants, which is not always the window's own: loading a
 * cloud builds a new adapter, and reading `window.devicePixelRatio` there
 * would silently discard a ratio the host had set for this view.
 */
let currentDevicePixelRatio = window.devicePixelRatio;
let loadGeneration = 0;
let fixedPointDiameterCssPx = 2;
let autoPointScale = 0.5;
const telemetryEnvironment = (): TelemetryEnvironment =>
  captureTelemetryEnvironment(gpuView.getDevice()?.getHandle()?.adapterInfo);
const telemetry: TelemetryRecorder = createTelemetryRecorder({
  environment: telemetryEnvironment,
});

const setMessage = (text: string, error = false): void => {
  message.textContent = text;
  message.classList.toggle("error", error);
};

const pointSizeMode = (): PointSizeMode =>
  pointSizeModeSelect.value === "auto" ? "auto" : "fixed";

const pointPresentation = (): PointPresentation =>
  pointSizeMode() === "auto"
    ? { mode: "auto", userScale: autoPointScale }
    : { mode: "fixed", diameterCssPx: fixedPointDiameterCssPx };

const syncPointSizeControl = (): void => {
  const auto = pointSizeMode() === "auto";
  pointSizeLabel.textContent = auto ? "Auto scale" : "Size (CSS px)";
  pointSizeInput.min = "0.25";
  pointSizeInput.max = auto ? "2" : "8";
  pointSizeInput.step = auto ? "0.05" : "0.25";
  pointSizeInput.value = String(
    auto ? autoPointScale : fixedPointDiameterCssPx,
  );
  pointSizeValue.value = auto
    ? `${autoPointScale.toFixed(2)}×`
    : `${fixedPointDiameterCssPx.toFixed(2)} px`;
};

const applyPointPresentation = (): void => {
  controller?.setPresentation(pointPresentation());
  scheduleRender();
};

const numberFrom = (input: HTMLInputElement): number | null => {
  const text = input.value.trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
};

const fixedPointBudget = (): number => {
  const value = numberFrom(pointBudgetInput);
  return value !== null && value >= 1 ? Math.floor(value) : 2_000_000;
};

const transpose = (matrix: ArrayLike<number>): number[] => [
  matrix[0]!,
  matrix[4]!,
  matrix[8]!,
  matrix[12]!,
  matrix[1]!,
  matrix[5]!,
  matrix[9]!,
  matrix[13]!,
  matrix[2]!,
  matrix[6]!,
  matrix[10]!,
  matrix[14]!,
  matrix[3]!,
  matrix[7]!,
  matrix[11]!,
  matrix[15]!,
];

/**
 * The projection mode is read from the camera, never guessed from a number:
 * the library projects a world spacing to pixels by a different law per mode,
 * and a parallel camera's view angle is meaningless rather than absent.
 */
const cameraView = (): CameraView => {
  const width = Math.max(1, viewer.clientWidth);
  const height = Math.max(1, viewer.clientHeight);
  const common = {
    viewProj: transpose(
      camera.getCompositeProjectionMatrix(width / height, -1, 1),
    ),
    position: [...camera.getPosition()] as [number, number, number],
    viewportWidthCssPx: width,
    viewportHeightCssPx: height,
  };
  return camera.getParallelProjection()
    ? {
        ...common,
        projection: "orthographic",
        parallelScale: camera.getParallelScale(),
      }
    : {
        ...common,
        projection: "perspective",
        fovY: (camera.getViewAngle() * Math.PI) / 180,
      };
};

const telemetryState = (): unknown => ({
  source: loadedName || null,
  sourcePoints: loadedPointCount,
  camera: {
    selectionView: cameraView(),
    focalPoint: [...camera.getFocalPoint()],
    viewUp: [...camera.getViewUp()],
  },
  settings: {
    fixedPointBudget: fixedPointBudget(),

    pointPresentation: pointPresentation(),
    devicePixelRatio: currentDevicePixelRatio,
  },
  controller: controller?.stats() ?? null,
  adapter: adapter?.stats() ?? null,
});

type CoreWorkSnapshot = {
  readonly controllerRevision: number;
  readonly rendererRevision: number;
};

let lastPresentedCoreWork: CoreWorkSnapshot | null = null;

/** Reasons this presentation cannot describe steady-state rendering cost. */
const frameContamination = (): string[] => {
  const cloud = controller?.stats();
  const rendererState = adapter?.stats();
  if (cloud === undefined || rendererState === undefined) {
    lastPresentedCoreWork = null;
    return ["no-controller"];
  }
  const reasons: string[] = [];
  const current = {
    controllerRevision: cloud.workRevision,
    rendererRevision: rendererState.workRevision,
  };
  if (lastPresentedCoreWork === null) {
    reasons.push("first-core-frame");
  } else {
    if (
      current.controllerRevision !== lastPresentedCoreWork.controllerRevision
    ) {
      reasons.push("controller-work-overlap");
    }
    if (current.rendererRevision !== lastPresentedCoreWork.rendererRevision) {
      reasons.push("renderer-resource-change");
    }
  }
  if (cloud.inFlight > 0 || cloud.queuedTiles > 0)
    reasons.push("tile-work-wanted");
  if (cloud.physicalTileOperations > 0) reasons.push("tile-work-physical");
  if (cloud.hierarchyInFlight > 0 || cloud.queuedPages > 0)
    reasons.push("hierarchy-work-wanted");
  if (cloud.physicalHierarchyOperations > 0)
    reasons.push("hierarchy-work-physical");
  if (cloud.selection.targetUndecodedTiles > 0)
    reasons.push("selected-tiles-undecoded");
  if (cloud.workPending) reasons.push("required-work-pending");
  lastPresentedCoreWork = current;
  return reasons;
};

const motion = createMotionSignal();
let renderedCamera: CameraView | undefined;
const applyPointBudget = () => controller?.setPointBudget(fixedPointBudget());

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

const points = (value: number): string => Math.round(value).toLocaleString();
const millis = (value: number | null): string =>
  value === null ? "—" : `${value.toFixed(1)} ms`;
const mib = (bytes: number): string => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

const FRAME_RATE_CHART_WIDTH = 320;
const FRAME_RATE_CHART_HEIGHT = 80;
const FRAME_RATE_CHART_MAX = 120;
const FRAME_RATE_SAMPLE_CAPACITY = 90;
const FRAME_RATE_FILTER_WEIGHT = 0.15;
const FRAME_RATE_IDLE_MS = 250;
const frameRateSamples: number[] = [];
let lastFramePresentedAt: number | null = null;
let filteredFrameIntervalMs: number | null = null;
let frameRateLastActiveAt: number | null = null;
let frameRateIdle = true;
let frameRateTickQueued = false;
let frameRateGeneration = 0;

const frameRateY = (fps: number): number =>
  FRAME_RATE_CHART_HEIGHT *
  (1 - Math.min(Math.max(fps, 0), FRAME_RATE_CHART_MAX) / FRAME_RATE_CHART_MAX);

const formatFrameRate = (fps: number): string =>
  `${fps < 100 ? fps.toFixed(1) : Math.round(fps).toLocaleString()} fps`;

/** Add one filtered cadence sample to the graph. */
const plotFrameRate = (filteredFps: number): void => {
  frameRateSamples.push(filteredFps);
  if (frameRateSamples.length > FRAME_RATE_SAMPLE_CAPACITY) {
    frameRateSamples.shift();
  }

  // Right-align a partial history so the newest frame is always at the live
  // edge of the graph. Once full, each new sample advances the line one slot.
  const firstSlot = FRAME_RATE_SAMPLE_CAPACITY - frameRateSamples.length;
  const plotted = frameRateSamples.map((sample, index) => {
    const slot = firstSlot + index;
    return {
      x:
        (slot / Math.max(FRAME_RATE_SAMPLE_CAPACITY - 1, 1)) *
        FRAME_RATE_CHART_WIDTH,
      y: frameRateY(sample),
    };
  });
  const pointsAttribute = plotted
    .map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`)
    .join(" ");
  const first = plotted[0]!;
  const latest = plotted[plotted.length - 1]!;

  frameRateLine.setAttribute("points", pointsAttribute);
  frameRateArea.setAttribute(
    "d",
    `M ${first.x.toFixed(1)} ${FRAME_RATE_CHART_HEIGHT} ` +
      `L ${pointsAttribute.replaceAll(",", " ")} ` +
      `L ${latest.x.toFixed(1)} ${FRAME_RATE_CHART_HEIGHT} Z`,
  );
  frameRateLatest.setAttribute("cx", latest.x.toFixed(1));
  frameRateLatest.setAttribute("cy", latest.y.toFixed(1));
  frameRateLatest.removeAttribute("hidden");
};

/**
 * Measure displayed frame cadence, not reciprocal render cost.
 *
 * A 3 ms paint means the renderer has headroom; it does not mean a 60 Hz
 * display showed 333 frames. Multiple renders before the next animation tick
 * are coalesced because the display can present only their final result.
 */
const sampleFrameRate = (presentedAt: number): number | null => {
  frameRateLastActiveAt = presentedAt;
  frameRateIdle = false;
  const previous = lastFramePresentedAt;
  lastFramePresentedAt = presentedAt;
  if (previous === null) return null;
  const intervalMs = presentedAt - previous;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;

  filteredFrameIntervalMs =
    filteredFrameIntervalMs === null
      ? intervalMs
      : filteredFrameIntervalMs * (1 - FRAME_RATE_FILTER_WEIGHT) +
        intervalMs * FRAME_RATE_FILTER_WEIGHT;
  const currentFps = 1000 / intervalMs;
  const filteredFps = 1000 / filteredFrameIntervalMs;
  plotFrameRate(filteredFps);
  frameRateValue.value = formatFrameRate(currentFps);
  frameRateFilteredValue.value = formatFrameRate(filteredFps);
  frameRateChart.setAttribute(
    "aria-label",
    `${formatFrameRate(currentFps)} current, ` +
      `${formatFrameRate(filteredFps)} average, plotted over the latest ` +
      `${frameRateSamples.length} rendered frames`,
  );
  return intervalMs;
};

/** Coalesce the synchronous costs of paints landing in one presentation. */
let pendingVtkFrameMs: number | null = null;
const recordFrameRate = (vtkFrameMs: number): void => {
  pendingVtkFrameMs =
    pendingVtkFrameMs === null
      ? vtkFrameMs
      : Math.max(pendingVtkFrameMs, vtkFrameMs);
  if (frameRateTickQueued) return;
  frameRateTickQueued = true;
  const generation = frameRateGeneration;
  requestAnimationFrame((presentedAt) => {
    // Loading a new cloud resets the graph. A presentation callback belonging
    // to the previous one must not put its last frame into the new history.
    if (generation !== frameRateGeneration) return;
    frameRateTickQueued = false;
    const hostFrameMs = sampleFrameRate(presentedAt);
    const measuredVtkFrameMs = pendingVtkFrameMs;
    pendingVtkFrameMs = null;
    if (hostFrameMs === null || measuredVtkFrameMs === null) return;
    if (telemetry.isActive()) {
      const contamination = frameContamination();
      telemetry.recordFrame({
        presentedAtMs: presentedAt,
        rafIntervalMs: hostFrameMs,
        vtkCpuMs: measuredVtkFrameMs,
        governorFrameMs: hostFrameMs,
        reportedToGovernor: false,
        capacitySampleEligible: contamination.length === 0,
        capacitySamplePending: false,
        contamination,
        state: telemetryState(),
      });
    }
  });
};

const resetFrameRate = (): void => {
  frameRateGeneration += 1;
  frameRateTickQueued = false;
  pendingVtkFrameMs = null;
  lastPresentedCoreWork = null;
  frameRateSamples.length = 0;
  lastFramePresentedAt = null;
  filteredFrameIntervalMs = null;
  frameRateLastActiveAt = null;
  frameRateIdle = true;
  frameRateLine.setAttribute("points", "");
  frameRateArea.setAttribute("d", "");
  frameRateLatest.setAttribute("hidden", "");
  frameRateValue.value = "— fps";
  frameRateFilteredValue.value = "— fps";
  frameRateChart.setAttribute("aria-label", "No frame-rate samples yet");
};

const updateFrameRateIdle = (now: number): void => {
  if (
    frameRateIdle ||
    frameRateLastActiveAt === null ||
    now - frameRateLastActiveAt < FRAME_RATE_IDLE_MS
  ) {
    return;
  }
  frameRateIdle = true;
  lastFramePresentedAt = null;
  filteredFrameIntervalMs = null;
  plotFrameRate(0);
  frameRateValue.value = "0.0 fps";
  frameRateFilteredValue.value = "0.0 fps";
  frameRateChart.setAttribute(
    "aria-label",
    `0.0 fps, idle, plotted over the latest ${frameRateSamples.length} samples`,
  );
};

/**
 * One diagnostics line, kept as label and value rather than as padded text.
 *
 * The panel refreshes ten times a second, and every value in it changes width
 * as it changes: a wrapped line would reflow the rows below it and the table
 * would never sit still long enough to read. Laying the two out as columns
 * that clip instead of wrap fixes every row's position for as long as the
 * section's shape holds.
 */
type StatRow = { label: string; value: string };
type StatSection = { title: string; rows: StatRow[] };

const row = (label: string, value: string): StatRow => ({ label, value });

const cloudLines = (): StatSection | null => {
  const cloud = controller?.stats();
  const drawn = adapter?.stats();
  if (!cloud || !drawn) return null;
  const { selection } = cloud;
  return {
    title: "Cloud",
    rows: [
      row("source", loadedName),
      row("points", points(loadedPointCount)),
      row(
        "selection",
        `${points(selection.targetPoints)} in ${selection.targetTiles} tiles`,
      ),
      row("point budget", points(cloud.pointBudget)),
      row("importance", selection.projectedImportance.toFixed(2)),
      row(
        "resident",
        `${points(cloud.residentPoints)} in ${cloud.residentTiles} tiles`,
      ),
      row("decoded", `${mib(cloud.decodedBytes)} in ${cloud.cachedTiles}`),
      row(
        "tile work",
        `${cloud.inFlight} wanted, ${cloud.queuedTiles} queued, ` +
          `${cloud.physicalTileOperations} physical`,
      ),
      row(
        "page work",
        `${cloud.hierarchyInFlight} wanted, ${cloud.queuedPages} queued, ` +
          `${cloud.physicalHierarchyOperations} physical`,
      ),
      row("drawn", `${points(drawn.drawnPoints)} in ${drawn.drawnTiles} tiles`),
      row("gpu", `${mib(drawn.gpuResidentBytes)} resident`),
      row("point diameter", `${drawn.diameterCssPx.toFixed(2)} css px`),
      row("last frame", millis(lastFrameMs)),
    ],
  };
};

/**
 * Values are written into elements that already exist, and the table is only
 * rebuilt when its rows actually differ — otherwise ten rebuilds a second
 * would drop any text the reader had selected, and would lose the tooltip on
 * whichever row they were hovering.
 */
let renderedShape = "";
const renderedValues = new Map<string, HTMLElement>();

const renderStats = (sections: StatSection[]): void => {
  const shape = sections
    .map(({ title, rows }) => `${title}:${rows.map((r) => r.label).join(",")}`)
    .join("|");
  if (shape !== renderedShape) {
    renderedShape = shape;
    renderedValues.clear();
    stats.replaceChildren(
      ...sections.flatMap(({ title, rows }) => {
        const heading = document.createElement("h2");
        heading.textContent = title;
        const grid = document.createElement("dl");
        for (const { label } of rows) {
          const name = document.createElement("dt");
          name.textContent = label;
          const value = document.createElement("dd");
          renderedValues.set(`${title}/${label}`, value);
          grid.append(name, value);
        }
        return [heading, grid];
      }),
    );
  }
  for (const { title, rows } of sections) {
    for (const { label, value } of rows) {
      const cell = renderedValues.get(`${title}/${label}`);
      if (!cell || cell.textContent === value) continue;
      cell.textContent = value;
      // The column clips rather than wraps, so the full text has to stay
      // reachable for the rows that overflow it — a source URL, mostly.
      cell.title = value;
    }
  }
};

const updateTelemetryStatus = (): void => {
  const summary = telemetry.summary();
  const webgpu = summary.environment.webgpu;
  const renderer = webgpu.renderer ?? "renderer unavailable";
  const rendererKind = webgpu.softwareRenderer ? "software" : "GPU";
  const state = summary.active
    ? `Recording ${summary.events.toLocaleString()} events`
    : summary.events > 0
      ? `Stopped ${summary.events.toLocaleString()} events`
      : "Off";
  telemetryStatus.value = `${state} · ${rendererKind}: ${renderer}`;
  telemetryStatus.title = telemetryStatus.value;
  telemetryToggle.textContent = summary.active ? "Stop" : "Start";
  telemetryDownload.disabled = summary.events === 0;
  telemetryClear.disabled = summary.events === 0;
};

const updateDiagnostics = (): void => {
  updateFrameRateIdle(performance.now());
  const cloud = cloudLines();
  renderStats(cloud ? [cloud] : []);
  if (telemetry.isActive()) updateTelemetryStatus();
};

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------

/**
 * Coalescing render request handed to the controller and the adapter. The
 * interactor paints its own animation frames, so a second paint in the same
 * frame would double the cost the budget loop is measuring.
 */
/**
 * The scene's extent changed, so the clipping range no longer bounds it.
 *
 * Tiles arrive after the camera is framed, so a range computed when the
 * renderer was empty clips away everything that streams in afterwards — the
 * view stays black until some gesture makes an interactor style recompute it.
 * Recomputing costs a pass over the actors, so it is done when the scene
 * actually changed rather than on every frame.
 */
let clippingDirty = true;
const scheduleRender = (): void => {
  if (frameQueued) return;
  frameQueued = true;
  requestAnimationFrame(() => {
    frameQueued = false;
    if (interactor.isAnimating()) return;
    if (clippingDirty && renderer.getActors().length > 0) {
      clippingDirty = false;
      renderer.resetCameraClippingRange();
    }
    frameStartedAt = performance.now();
    interactor.render();
    frameStartedAt = null;
  });
};

const updateMember = (): void => {
  if (!controller || !adapter) return;
  adapter.setResourceCeilingBytes(controller.workInputs().memoryBudgetBytes);
};

interactor.onRenderEvent(() => {
  const startedAt = frameStartedAt;
  const completedAt = performance.now();
  frameStartedAt = null;
  if (startedAt !== null) {
    lastFrameMs = completedAt - startedAt;
  }
  const view = cameraView();
  controller?.setCamera(view);
  updateMember();
  if (renderedCamera && !sameCameraView(renderedCamera, view))
    motion.cameraChanged();
  renderedCamera = view;
  if (startedAt !== null) {
    if (controller) recordFrameRate(lastFrameMs);
  }
});

interactor.onStartAnimation(() => {
  motion.begin();
  controller?.beginInteraction();
});

interactor.onAnimation(() => {
  frameStartedAt = performance.now();
});

interactor.onEndAnimation(() => {
  motion.end();
  controller?.endInteraction();
  const focalPoint = camera.getFocalPoint();
  interactorStyle.setCenterOfRotation(
    focalPoint[0],
    focalPoint[1],
    focalPoint[2],
  );
  // The interactor paints once more immediately after this event; that paint
  // is a real frame and gets timed like any other.
  frameStartedAt = performance.now();
});

// ---------------------------------------------------------------------------
// Cloud lifecycle
// ---------------------------------------------------------------------------

const disposeCloud = (): void => {
  // Teardown supersedes any load still in flight. Without this a dispose
  // landing between the source opening and the controller being built is
  // simply undone by the load it was meant to cancel, which then wires a
  // controller into a page that asked for nothing.
  loadGeneration += 1;
  controller?.dispose();
  adapter?.dispose();
  loadedSource?.dispose?.();
  controller = null;
  adapter = null;
  loadedSource = null;
  loadedName = "";
  loadedPointCount = 0;

  framing = null;
  resetFrameRate();
  // Framing the next cloud is not motion the user asked for: this view stops
  // feeding cameras, so its baseline has to go with it.
  renderedCamera = undefined;
};

const VIEW_ANGLE = 38;
/** Degrees above the horizon the opening view looks down from. */
const START_ELEVATION = 60;
/** Degrees around the up axis, so the opening view is not axis-aligned. */
const START_AZIMUTH = -60;
const RADIANS = Math.PI / 180;

/**
 * Frame the cloud and put the orbit point in the middle of it.
 *
 * The extent comes from the source's stated data bounds, never from the root
 * node's: a COPC root node is a cube spanning the octree, not the data, so for
 * a survey far wider than it is tall the cube's centre floats high above the
 * ground and every orbit would swing about a point in the sky. A source that
 * states no bounds leaves that cube as the only estimate — and nothing here
 * reads a tile, so opening a cloud costs one hierarchy page and the tiles the
 * first selection actually wants.
 */
const frameRoot = async (source: TileSource): Promise<void> => {
  const stated = source.metadata().bounds;
  const entries = await source.nodes(ROOT_KEY);
  const root = entries.find(
    ({ key }) => key.level === 0 && key.x === 0 && key.y === 0 && key.z === 0,
  );
  if (!root) throw new Error("The COPC hierarchy has no root node");

  // A header carrying an unset or inverted extent is worse than none: it would
  // put the camera somewhere no data is and leave the view blank.
  const usable =
    stated !== undefined &&
    stated.min.every((value, axis) => {
      const top = stated.max[axis]!;
      return Number.isFinite(value) && Number.isFinite(top) && top >= value;
    });
  const extent = usable ? stated : root.bounds;
  const low = [...extent.min];
  const high = [...extent.max];

  framing = {
    center: low.map((value, axis) => (value + high[axis]!) / 2),
    radius: Math.max(
      Math.hypot(...high.map((value, axis) => value - low[axis]!)) / 2,
      1e-6,
    ),
    bounds: [low[0]!, high[0]!, low[1]!, high[1]!, low[2]!, high[2]!],
  };
  applyFraming();
};

/** Put the camera back where loading the current cloud put it. */
const applyFraming = (): void => {
  if (framing === null) return;
  const { center, radius, bounds } = framing;
  // Far enough back that a sphere of that radius fits the vertical field.
  const distance = radius / Math.tan((VIEW_ANGLE / 2) * RADIANS);
  const elevation = START_ELEVATION * RADIANS;
  const azimuth = START_AZIMUTH * RADIANS;
  const offset = [
    Math.cos(elevation) * Math.cos(azimuth),
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation),
  ];

  camera.setFocalPoint(center[0]!, center[1]!, center[2]!);
  camera.setPosition(
    center[0]! + offset[0]! * distance,
    center[1]! + offset[1]! * distance,
    center[2]! + offset[2]! * distance,
  );
  camera.setViewUp(...WORLD_UP);
  camera.setViewAngle(VIEW_ANGLE);
  // Panning reads its depth reference from this point. It defaults to the
  // world origin, which for data in a projected CRS is tens of kilometres
  // away, and a pan referenced from there moves the scene by kilometres per
  // pixel.
  interactorStyle.setCenterOfRotation(center[0]!, center[1]!, center[2]!);
  // A parallel camera has no eye distance to frame from, so the world height
  // the viewport spans is stated directly.
  camera.setParallelScale(radius);
  // Set the range from the data's own bounds rather than from the renderer's
  // props, which are empty until something is selected. Selection culls
  // against this frustum, so a range left over from a nearer scene rejects
  // every node of a wider one — and with nothing selected there is never an
  // actor to trigger a recompute. That deadlock is permanent: a blank view
  // that no amount of waiting resolves.
  renderer.resetCameraClippingRange(bounds);
  clippingDirty = true;
};

const instrumentSource = (source: TileSource): TileSource => ({
  metadata: () => source.metadata(),
  dispose: () => source.dispose?.(),
  async nodes(key, options) {
    const finish = telemetry.isActive()
      ? telemetry.beginWork("hierarchy", { key: keyToString(key) })
      : null;
    try {
      const nodes = await source.nodes(key, options);
      finish?.("ok", { entries: nodes.length });
      return nodes;
    } catch (error) {
      finish?.(options?.signal?.aborted ? "cancelled" : "error", {
        error: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  },
  async loadTile(key, options) {
    const finish = telemetry.isActive()
      ? telemetry.beginWork("tile-load", { key: keyToString(key) })
      : null;
    try {
      const tile = await source.loadTile(key, options);
      finish?.("ok", {
        points: tile.pointCount,
        bytes: tile.positions.byteLength + (tile.rgb?.byteLength ?? 0),
      });
      return tile;
    } catch (error) {
      finish?.(options?.signal?.aborted ? "cancelled" : "error", {
        error: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  },
});

const loadSource = async (
  name: string,
  sourcePromise: Promise<TileSource>,
): Promise<void> => {
  setMessage(`Reading ${name}…`);
  const finishSourceOpen = telemetry.isActive()
    ? telemetry.beginWork("source-open", { source: name })
    : null;
  // Tear down first, then claim the generation: disposeCloud() bumps it to
  // cancel whatever was in flight, so a number taken before that call would be
  // stale the moment it was read.
  disposeCloud();
  const generation = ++loadGeneration;
  try {
    const openedSource = await sourcePromise;
    if (generation !== loadGeneration) {
      finishSourceOpen?.("cancelled");
      openedSource.dispose?.();
      return;
    }
    finishSourceOpen?.("ok", {
      points: openedSource.metadata().pointCount,
    });
    const source = instrumentSource(openedSource);
    loadedSource = source;
    await frameRoot(source);
    if (generation !== loadGeneration) return;
    loadedName = name;
    loadedPointCount = source.metadata().pointCount;
    adapter = createRendererAdapter({
      renderer,
      scheduleRender,
      devicePixelRatio: currentDevicePixelRatio,
    });
    controller = createLodController({
      source,
      // and runs before the first camera reaches the controller, so nothing is
      // ever selected against a budget the panel did not ask for.
      fetchConcurrency: 6,
      cacheBytes: 256 * 1024 ** 2,
      refinementCutoffPx: 0.75,
      presentation: pointPresentation(),
      onTiles: (batch) => {
        const finish = telemetry.isActive()
          ? telemetry.beginWork("renderer-batch", {
              addedTiles: batch.added.length,
              removedTiles: batch.removed.length,
              addedPoints: batch.added.reduce(
                (total, { tile }) => total + tile.pointCount,
                0,
              ),
            })
          : null;
        try {
          adapter?.applyBatch(batch);
          finish?.(adapter === null ? "cancelled" : "ok");
        } catch (error) {
          finish?.("error", {
            error: error instanceof Error ? error.name : "unknown",
          });
          throw error;
        }
        clippingDirty = true;
      },
      onPointDiameterCssPx: (diameter) =>
        adapter?.setPointDiameterCssPx(diameter),
      onDrawPlan: (plan) => adapter?.applyDrawPlan(plan),
      onWorkChange: () => {
        updateMember();
      },
      onError: (error) => {
        console.error(error);
        setMessage(String(error), true);
      },
      scheduleRender,
    });
    applyPointBudget();
    controller.setCamera(cameraView());
    setMessage(`${name}: ${points(loadedPointCount)} points`);
    if (telemetry.isActive()) {
      telemetry.recordState("source-loaded", telemetryState());
    }
    scheduleRender();
  } catch (error) {
    finishSourceOpen?.("error", {
      error: error instanceof Error ? error.name : "unknown",
    });
    if (generation !== loadGeneration) return;
    disposeCloud();
    const text = error instanceof Error ? error.message : String(error);
    setMessage(`Could not load ${name}: ${text}`, true);
    if (telemetry.isActive()) {
      telemetry.recordState("source-error", {
        source: name,
        error: text,
      });
    }
  }
};

const copcSource = (source: string | Blob): Promise<TileSource> =>
  createCopcWorkerTileSource({
    source,
    createWorker: () =>
      new Worker(new URL("../copc.worker.ts", import.meta.url), {
        type: "module",
      }),
    lazPerfWasmUrl: new URL("/laz-perf.wasm", window.location.href).href,
  });

const localFileSource = (file: File): Promise<TileSource> => copcSource(file);

/**
 * Keep the address bar showing the cloud on screen, so the page can be
 * reloaded or the link handed to someone and land on the same scene. A local
 * file has no URL to share, so it clears the parameter instead.
 */
const showInAddressBar = (url: string | null): void => {
  const target = new URL(window.location.href);
  if (url === null) target.searchParams.delete("url");
  else target.searchParams.set("url", url);
  window.history.replaceState(null, "", target);
};

const loadUrl = (): void => {
  const url = urlInput.value.trim();
  if (!url) {
    setMessage("Enter a COPC URL.", true);
    return;
  }
  showInAddressBar(url);
  void loadSource(url, copcSource(url));
};

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

/**
 * Switching projection preserves the world height the viewport covers, so the
 * toggle changes the selection law without re-framing the scene: an
 * orthographic camera refines on zoom (`parallelScale`) rather than on
 * approach.
 */
const syncProjection = (): void => {
  const parallel = projectionSelect.value === "orthographic";
  const halfAngle = (camera.getViewAngle() * Math.PI) / 360;
  if (parallel && !camera.getParallelProjection()) {
    camera.setParallelScale(
      Math.max(camera.getDistance() * Math.tan(halfAngle), 1e-6),
    );
  } else if (!parallel && camera.getParallelProjection()) {
    const distance = camera.getParallelScale() / Math.tan(halfAngle);
    const focal = camera.getFocalPoint();
    const direction = camera.getDirectionOfProjection();
    camera.setPosition(
      focal[0] - direction[0] * distance,
      focal[1] - direction[1] * distance,
      focal[2] - direction[2] * distance,
    );
  }
  camera.setParallelProjection(parallel);
  renderer.resetCameraClippingRange();
  scheduleRender();
};

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  sceneSelect.value = "";
  urlInput.value = "";
  showInAddressBar(null);
  void loadSource(file.name, localFileSource(file));
});

resetViewButton.addEventListener("click", () => {
  if (framing === null) return;
  applyFraming();
  // The controller selects against the camera it was last given, so the new
  // one has to reach it before the next frame is drawn against the old one.
  controller?.setCamera(cameraView());
  scheduleRender();
});

loadUrlButton.addEventListener("click", loadUrl);
urlInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") loadUrl();
});

const startTelemetry = (): void => {
  telemetry.start();
  telemetry.recordState("recording-started", telemetryState());
  updateTelemetryStatus();
};

const stopTelemetry = (): void => {
  telemetry.recordState("recording-stopped", telemetryState());
  telemetry.stop();
  updateTelemetryStatus();
};

const markTelemetry = (label: string): void => {
  const normalized = label.trim().slice(0, 128);
  if (normalized.length === 0 || !telemetry.isActive()) return;
  telemetry.recordState(`marker:${normalized}`, telemetryState());
};

telemetryToggle.addEventListener("click", () => {
  if (telemetry.isActive()) stopTelemetry();
  else startTelemetry();
});

telemetryDownload.addEventListener("click", () => telemetry.download());

telemetryClear.addEventListener("click", () => {
  telemetry.clear();
  if (telemetry.isActive()) {
    telemetry.recordState("recording-cleared", telemetryState());
  }
  updateTelemetryStatus();
});

pointBudgetInput.addEventListener("change", applyPointBudget);

pointSizeModeSelect.addEventListener("change", () => {
  syncPointSizeControl();
  applyPointPresentation();
});

pointSizeInput.addEventListener("input", () => {
  const value = numberFrom(pointSizeInput);
  if (value === null || value <= 0) return;
  if (pointSizeMode() === "auto") autoPointScale = value;
  else fixedPointDiameterCssPx = value;
  syncPointSizeControl();
  applyPointPresentation();
});

projectionSelect.addEventListener("change", syncProjection);

window.addEventListener("resize", () => {
  currentDevicePixelRatio = window.devicePixelRatio;
  adapter?.setDevicePixelRatio(currentDevicePixelRatio);
  scheduleRender();
});

syncPointSizeControl();
// The panel runs on its own clock: driving it from the render loop would leave
// it a frame stale exactly when the view stops painting, and would charge its
// cost to the budget it is reporting on.
updateDiagnostics();
setInterval(updateDiagnostics, DIAGNOSTICS_INTERVAL_MS);

// Every browser check passes an explicit `?url=`, so the default below is the
// interactive opening scene only and nothing under test observes it.
const initialParameters = new URLSearchParams(window.location.search);
const initialUrl = initialParameters.get("url") ?? HOSTED_POINT_CLOUDS[0]!.url;
urlInput.value = initialUrl;
const exampleSceneSelect = installExampleSceneSelect(sceneSelect, {
  kind: "points",
  currentValue: initialUrl,
  onSelect: (url) => {
    urlInput.value = url;
    loadUrl();
  },
});
// A URL typed by hand is no longer whichever scene the list is showing.
urlInput.addEventListener("input", () =>
  exampleSceneSelect.setCurrent({ kind: "points", value: urlInput.value }),
);
if (initialParameters.get("telemetry") === "1") startTelemetry();
loadUrl();

/**
 * Gesture capture, so a benchmark can replay a hand-driven camera path rather
 * than one this file described. It reads the same camera the page renders
 * from, and records nothing until asked, so an ordinary session is unchanged.
 */
const inputRecorder: InputRecorder = createInputRecorder({
  viewer,
  pose: () => ({
    position: [...camera.getPosition()] as [number, number, number],
    focalPoint: [...camera.getFocalPoint()] as [number, number, number],
    viewUp: [...camera.getViewUp()] as [number, number, number],
    viewAngle: camera.getViewAngle(),
    parallelScale: camera.getParallelScale(),
    parallelProjection: !!camera.getParallelProjection(),
  }),
  environment: telemetryEnvironment,
});
if (recordingRequested()) {
  installRecorderOverlay(inputRecorder, {
    telemetry: {
      start: startTelemetry,
      stop: stopTelemetry,
      isActive: () => telemetry.isActive(),
      download: (filename) => telemetry.download(filename),
      summary: () => telemetry.summary(),
    },
  });
}

// Driving handles for browser checks. Everything here drives the page the way
// a user or a host would — the camera moves, the panel changes, a frame is
// requested — rather than reaching past it into the library, so a check that
// passes says the assembled page works, not that the modules do.
Object.assign(window, {
  pointCloudRecorder: inputRecorder,
  pointCloudExample: {
    stats: () => ({
      controller: controller?.stats() ?? null,
      adapter: adapter?.stats() ?? null,

      lastFrameMs,
      motion: motion.state(),
      source: loadedName || null,
      sourcePoints: loadedPointCount,
    }),

    telemetry: {
      start: startTelemetry,
      stop: stopTelemetry,
      clear: () => {
        telemetry.clear();
        if (telemetry.isActive()) {
          telemetry.recordState("recording-cleared", telemetryState());
        }
        updateTelemetryStatus();
      },
      isActive: () => telemetry.isActive(),
      mark: markTelemetry,
      environment: (): TelemetryEnvironment => telemetry.summary().environment,
      summary: () => telemetry.summary(),
      trace: (): TelemetryTrace => telemetry.trace(),
      download: () => telemetry.download(),
    },

    /**
     * Both sides' key sets, so a check can assert they agree rather than
     * inferring agreement from two counts that happen to match.
     */
    keys: () => ({
      controller: controller?.activeKeys() ?? null,
      adapter: adapter?.activeKeys() ?? null,
    }),

    /** The CSS size selection is computed against, after any resize. */
    viewport: () => ({
      width: viewer.clientWidth,
      height: viewer.clientHeight,
    }),

    /**
     * What the renderer itself is holding, read from the scene rather than
     * from the adapter that put it there.
     *
     * Every other statistic here comes from a handle that a leak takes with
     * it: a disposed adapter reports nothing, so an actor it abandoned in the
     * renderer is invisible to all of them. This is the one place a stale
     * actor can actually be seen, and the point size is read off the actor
     * that will draw it, so a device-pixel-ratio change is observed as an
     * effect on the scene instead of as a setter echoing its argument.
     */
    scene: () => {
      const actors = renderer.getActors();
      const first = actors[0] as vtkActor | undefined;
      return {
        actors: actors.length,
        pointSizeDevicePx: first
          ? (first.getProperty().getPointSize() ?? null)
          : null,
        mapperPointSizeScale: first
          ? ((
              first.getMapper() as { getPointSizeScale?: () => number }
            ).getPointSizeScale?.() ?? null)
          : null,
      };
    },
    setProjection: (projection: Projection) => {
      projectionSelect.value = projection;
      syncProjection();
    },
    setPointBudget: (budget: number) => {
      pointBudgetInput.value = String(budget);
      applyPointBudget();
      scheduleRender();
    },
    dispose: disposeCloud,

    /** Resolves once the source has opened and its first selection has run. */
    load: (url: string): Promise<void> => {
      urlInput.value = url;
      return loadSource(url, copcSource(url));
    },

    camera: {
      read: () => ({
        position: [...camera.getPosition()],
        focalPoint: [...camera.getFocalPoint()],
        // Included because motion inference reads the whole view-projection
        // product: view-up moves the view matrix without moving the eye, and
        // vtk.js's trackball style orthogonalises it on interaction, so a
        // check that only compared eye and target could not tell a camera
        // that stood still from one whose basis was rewritten under it.
        viewUp: [...camera.getViewUp()],
        parallelScale: camera.getParallelScale(),
        viewAngle: camera.getViewAngle(),
        parallelProjection: !!camera.getParallelProjection(),
      }),
      /** Pick a support depth from exactly the point prefixes being drawn. */
      pick: (xCssPx: number, yCssPx: number) =>
        controller?.pickPoint(cameraView(), xCssPx, yCssPx) ?? null,
      /** Absolute placement, for a check that needs a known camera. */
      place: (next: {
        position?: readonly number[];
        focalPoint?: readonly number[];
        parallelScale?: number;
      }) => {
        if (next.position) {
          camera.setPosition(
            next.position[0]!,
            next.position[1]!,
            next.position[2]!,
          );
        }
        if (next.focalPoint) {
          camera.setFocalPoint(
            next.focalPoint[0]!,
            next.focalPoint[1]!,
            next.focalPoint[2]!,
          );
        }
        if (next.parallelScale !== undefined) {
          camera.setParallelScale(next.parallelScale);
        }
        const focalPoint = camera.getFocalPoint();
        interactorStyle.setCenterOfRotation(
          focalPoint[0],
          focalPoint[1],
          focalPoint[2],
        );
        renderer.resetCameraClippingRange();
        scheduleRender();
      },
      /** Orbit about the focal point, degrees. */
      azimuth: (degrees: number) => {
        camera.azimuth(degrees);
        renderer.resetCameraClippingRange();
        scheduleRender();
      },
      /** Move along the view axis; >1 approaches. Parallel cameras zoom. */
      dolly: (factor: number) => {
        if (camera.getParallelProjection()) {
          camera.setParallelScale(camera.getParallelScale() / factor);
        } else {
          camera.dolly(factor);
        }
        renderer.resetCameraClippingRange();
        scheduleRender();
      },
    },

    /** The anchor's draw switch, as a host toggling a layer would use it. */
    setVisible: (visible: boolean) => {
      adapter?.setVisible(visible);
      scheduleRender();
    },
    /** Streaming activation — what actually releases a hidden cloud's memory. */
    setActive: (active: boolean) => {
      controller?.setActive(active);
      scheduleRender();
    },
    setDevicePixelRatio: (ratio: number) => {
      currentDevicePixelRatio = ratio;
      adapter?.setDevicePixelRatio(ratio);
      scheduleRender();
    },
    render: () => scheduleRender(),
  },
});

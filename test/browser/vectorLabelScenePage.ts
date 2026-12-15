import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  vectorBasemap,
  type StyleSpecification,
} from "../../src/scene/index";
import { VIEWS, origin, type ViewName } from "./vectorLabelFixture";

const queued = { frames: new Set<number>(), timers: new Set<number>() };
const {
  requestAnimationFrame: requestFrame,
  cancelAnimationFrame: cancelFrame,
  setTimeout: startTimer,
  clearTimeout: clearTimer,
  setInterval: startInterval,
  clearInterval: clearIntervalTimer,
} = window;
window.requestAnimationFrame = (onComplete) => {
  const identifier = requestFrame((time) => {
    queued.frames.delete(identifier);
    onComplete(time);
  });
  queued.frames.add(identifier);
  return identifier;
};
window.cancelAnimationFrame = (identifier) => {
  queued.frames.delete(identifier);
  cancelFrame(identifier);
};
window.setTimeout = ((onComplete: () => void, delay?: number) => {
  const identifier = startTimer(() => {
    queued.timers.delete(identifier);
    onComplete();
  }, delay);
  queued.timers.add(identifier);
  return identifier;
}) as typeof setTimeout;
window.clearTimeout = (identifier) => {
  if (identifier !== undefined) queued.timers.delete(identifier as number);
  clearTimer(identifier);
};
window.setInterval = ((onComplete: () => void, delay?: number) => {
  const identifier = startInterval(onComplete, delay);
  queued.timers.add(identifier);
  return identifier;
}) as typeof setInterval;
window.clearInterval = (identifier) => {
  if (identifier !== undefined) queued.timers.delete(identifier as number);
  clearIntervalTimer(identifier);
};
Object.assign(window, {
  pendingCallbacks: () => ({
    frames: queued.frames.size,
    timers: queued.timers.size,
  }),
});

const statusElement = document.body;
const showError = (cause: unknown) => {
  statusElement.dataset.error = String(
    cause instanceof Error ? (cause.stack ?? cause.message) : cause,
  );
};

const font = ["Synthetic Sans Regular"];
const caption = (
  identifier: string,
  filter: unknown[],
  content: string,
  shade: string,
  extra: { layout?: object; paint?: object; sourceLayer?: string } = {},
) => ({
  id: identifier,
  type: "symbol",
  source: "omt",
  "source-layer": extra.sourceLayer ?? "place",
  filter,
  layout: {
    "text-field": content,
    "text-font": font,
    "text-size": 24,
    ...extra.layout,
  },
  paint: { "text-color": shade, ...extra.paint },
});

const mapStyle = {
  version: 8,
  glyphs: location.origin + "/vector/glyphs/{fontstack}/{range}.pbf",
  sprite: location.origin + "/vector/sprite/sprite",
  sources: {
    omt: {
      type: "vector",
      tiles: [location.origin + "/tiles/{z}/{x}/{y}.mvt"],
      minzoom: 14,
      maxzoom: 14,
    },
  },
  layers: [
    {
      id: "land",
      type: "background",
      paint: { "background-color": "#f2efe9" },
    },
    caption("sea", ["==", ["get", "class"], "ocean"], "AOO", "#202020", {
      sourceLayer: "water_name",
      layout: { "symbol-placement": "line" },
    }),
    caption("city-low", ["==", ["get", "class"], "city"], "OBO", "#0000d0"),
    caption("city-high", ["==", ["get", "class"], "city"], "BOAB", "#d00000", {
      paint: { "text-halo-color": "#ffffff", "text-halo-width": 2 },
    }),
    caption("suburb", ["==", ["get", "class"], "suburb"], "OOO", "#00a000"),
  ],
} as unknown as StyleSpecification;

const runFixture = async () => {
  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrameAt({ ...origin, height: 0 }),
    initialCamera: VIEWS.nadir,
    background: [1, 0, 1],
    onError: showError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer: mapLayer, labels: captions } = await viewer.add(
    globe({
      geometry: { segments: 32 },
      maximumZoom: 18,
      terrain: terrainRgb({ url: "/dem/{z}/{x}/{y}.png", maxZoom: 13 }),
      imagery: [vectorBasemap({ style: mapStyle, texelUnits: "css" })],
    }),
  ).ready;
  const labelLayer = captions[0]!;
  Object.assign(window, {
    labelStats: () => labelLayer.stats(),
    labelFading: () => labelLayer.fading(performance.now()),
  });

  let stage = "nadir";
  let presented = "";
  let lost = false;
  viewer.onFrame((_camera, summary) =>
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          lost ||
          presented === stage ||
          summary.uploadsPending ||
          viewer.stats().loop?.running ||
          mapLayer.transitioning() ||
          !mapLayer.presentedFrame()?.entries.length ||
          viewer.stats().requests.pending !== 0 ||
          !labelLayer.stats().settled ||
          labelLayer.fading(performance.now())
        )
          return;
        presented = stage;
        statusElement.dataset.stats = JSON.stringify({
          ...labelLayer.stats(),
          residentBytes: labelLayer.residentBytes(),
        });
        statusElement.dataset.status = stage;
      }),
    ),
  );
  window.addEventListener("view", (evt) => {
    const fieldName = (evt as CustomEvent<ViewName>).detail;
    stage = fieldName;
    viewer.navigation.setCamera(VIEWS[fieldName]);
  });
  window.addEventListener("lose-device", () => {
    void (async () => {
      const gpuDevice = viewer.host.device();
      if (!gpuDevice) throw new Error("WebGPU device unavailable");
      lost = true;
      gpuDevice.destroy();
      await gpuDevice.lost;
      stage = "recovered";
      lost = false;
      viewer.host.requestDeviceReset();
      viewer.invalidate();
    })().catch(showError);
  });
};

void runFixture().catch(showError);

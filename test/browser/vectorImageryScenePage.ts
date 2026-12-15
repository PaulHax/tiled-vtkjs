import { lookAt } from "../../src/core/sceneCamera";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  vectorBasemap,
  xyzImagery,
  type StyleSpecification,
} from "../../src/scene/index";

const TEST_TILE = { z: 14, x: 2621, y: 6331 };
const VIEW_CENTER = { u: 1350, v: 2600 };
const viewRect = [320, 240] as const;

const coordinates = (u: number, v: number) => {
  const n = 2 ** TEST_TILE.z;
  const longitude = ((TEST_TILE.x + u / 4096) / n) * 360 - 180;
  const mercator = Math.PI * (1 - (2 * (TEST_TILE.y + v / 4096)) / n);
  return {
    lon: longitude,
    lat: (Math.atan(Math.sinh(mercator)) * 180) / Math.PI,
  };
};
const baseOrigin = coordinates(VIEW_CENTER.u, VIEW_CENTER.v);
const sceneFrame = sceneFrameAt({ ...baseOrigin, height: 0 });
const cameraFor = (height: number) =>
  lookAt([0, 0, height], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: viewRect,
    verticalFov: Math.PI / 3,
    devicePixelRatio: 1,
  });

const statusElement = document.body;
const showError = (error: unknown) => {
  statusElement.dataset.error = String(error);
};

const runFixture = async () => {
  const variant = new URLSearchParams(location.search).get("mode") ?? "basemap";
  const mapLayers: StyleSpecification["layers"] = [
    ...(variant === "over"
      ? []
      : [
          {
            id: "land",
            type: "background",
            paint: { "background-color": "#f2efe9" },
          } as const,
        ]),
    {
      id: "water",
      type: "fill",
      source: "omt",
      "source-layer": "water",
      paint: { "fill-color": "#3070d0" },
    },
    {
      id: "roads",
      type: "line",
      source: "omt",
      "source-layer": "transportation",
      // Report unsupported blur in diagnostics.
      paint: { "line-color": "#e02020", "line-width": 10, "line-blur": 1 },
      layout: { "line-join": "round" },
    },
  ];
  const basemap = vectorBasemap({
    style: {
      version: 8,
      sources: {
        omt: {
          type: "vector",
          tiles: [location.origin + "/tiles/{z}/{x}/{y}.mvt"],
          maxzoom: 14,
          attribution:
            '<a href="https://synthetic.invalid/">Synthetic Tiles</a> &copy; Fixture Data',
        },
      },
      layers: mapLayers,
    },
    texelUnits: "css",
  });
  const rasterData = xyzImagery({
    url: "/raster/{z}/{x}/{y}.png",
    tileSize: 256,
    maxZoom: 19,
  });
  const imageryLayer =
    variant === "over"
      ? [rasterData, basemap]
      : variant === "under"
        ? [basemap, rasterData]
        : [basemap];

  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrame,
    initialCamera: cameraFor(600),
    background: [1, 0, 1],
    onError: showError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer: mapLayer } = await viewer.add(
    globe({
      geometry: { segments: 16 },
      maximumZoom: 22,
      imagery: imageryLayer,
    }),
  ).ready;

  let stage = "far";
  let presented = "";
  const lost = { pending: false };
  viewer.onFrame((_camera, summary) =>
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          summary.uploadsPending ||
          viewer.stats().loop?.running ||
          mapLayer.transitioning() ||
          !mapLayer.presentedFrame()?.entries.length ||
          presented === stage ||
          lost.pending
        )
          return;
        if (viewer.stats().requests.pending !== 0) return;
        presented = stage;
        statusElement.dataset.attributions = JSON.stringify(
          viewer.attributions(),
        );
        statusElement.dataset.unsupported = JSON.stringify(
          viewer.stats().unsupportedStyleFeatures,
        );
        statusElement.dataset.status = stage;
      }),
    ),
  );
  window.addEventListener("view", (evt) => {
    const height = (evt as CustomEvent<number>).detail;
    stage = "view-" + height;
    viewer.navigation.setCamera(cameraFor(height));
  });
  window.addEventListener("zoom-in", () => {
    stage = "near";
    viewer.navigation.setCamera(cameraFor(60));
  });
  window.addEventListener("lose-device", () => {
    void (async () => {
      const gpuDevice = viewer.host.device();
      if (!gpuDevice) throw new Error("WebGPU device unavailable");
      lost.pending = true;
      gpuDevice.destroy();
      await gpuDevice.lost;
      stage = "recovered";
      lost.pending = false;
      viewer.host.requestDeviceReset();
      viewer.invalidate();
    })().catch(showError);
  });
};

void runFixture().catch(showError);

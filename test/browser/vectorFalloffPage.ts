import { lookAt } from "../../src/core/sceneCamera";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  vectorBasemap,
} from "../../src/scene/index";

const viewRect = [320, 240] as const;
const query = new URLSearchParams(location.search);
const falloff = Number(query.get("falloff"));
const sceneFrame = sceneFrameAt({ lon: 5, lat: 52, height: 0 });
const CAMERA_HEIGHT = 1500;
const CAMERA_TILT = (50 * Math.PI) / 180;
const viewCamera = lookAt(
  [0, -CAMERA_HEIGHT * Math.tan(CAMERA_TILT), CAMERA_HEIGHT],
  [0, 0, 0],
  [0, 0, 1],
  { viewportCssPx: viewRect, verticalFov: Math.PI / 3, devicePixelRatio: 1 },
);

const statusElement = document.body;
const showError = (error: unknown) => {
  statusElement.dataset.error = String(error);
};

const runFixture = async () => {
  const basemap = vectorBasemap({
    style: {
      version: 8,
      sources: {
        omt: {
          type: "vector",
          tiles: [location.origin + "/tiles/{z}/{x}/{y}.mvt"],
          maxzoom: 14,
        },
      },
      layers: [
        {
          id: "zoom",
          type: "background",
          paint: {
            "background-color": [
              "interpolate",
              ["linear"],
              ["zoom"],
              0,
              "rgb(0, 0, 0)",
              22,
              "rgb(220, 0, 0)",
            ],
          },
        },
        {
          id: "water",
          type: "fill",
          source: "omt",
          "source-layer": "water",
          paint: { "fill-color": "#0000ff" },
        },
      ],
    },
    texelUnits: "css",
  });

  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrame,
    initialCamera: viewCamera,
    background: [1, 0, 1],
    onError: showError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer: mapLayer } = await viewer.add(
    globe({
      geometry: { segments: 16 },
      maximumZoom: 22,
      farImageryFalloff: falloff,
      imagery: [basemap],
    }),
  ).ready;

  viewer.onFrame((_camera, summary) =>
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          statusElement.dataset.status ||
          summary.uploadsPending ||
          viewer.stats().loop?.running ||
          mapLayer.transitioning() ||
          !mapLayer.presentedFrame()?.entries.length ||
          viewer.stats().requests.pending !== 0
        )
          return;
        statusElement.dataset.status = "settled";
      }),
    ),
  );
};

void runFixture().catch(showError);

import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  vectorBasemap,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";

const TEST_TILE = { z: 14, x: 2621, y: 6331 };
const n = 2 ** TEST_TILE.z;
const mercator = Math.PI * (1 - (2 * (TEST_TILE.y + 1400 / 4096)) / n);
const city = {
  lon: ((TEST_TILE.x + 2100 / 4096) / n) * 360 - 180,
  lat: (Math.atan(Math.sinh(mercator)) * 180) / Math.PI,
};

const rootNode = document.documentElement;
const viewCamera = (north: number) =>
  lookAt([0, north, 400], [0, north, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: Math.PI / 3,
    devicePixelRatio: 1,
  });
const isRed = (testData: Uint8ClampedArray, index: number) =>
  testData[index]! > 150 &&
  testData[index + 1]! < 80 &&
  testData[index + 2]! < 80;

const runFixture = async () => {
  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrameAt({ ...city, height: 0 }),
    initialCamera: viewCamera(
      new URLSearchParams(location.search).has("south") ? -900 : 0,
    ),
    onError: (cause) => {
      rootNode.dataset.error = String(cause);
    },
  });
  const { labels: captions } = await viewer.add(
    globe({
      geometry: { segments: 8 },
      imagery: [
        vectorBasemap({
          texelUnits: "css",
          style: {
            version: 8,
            glyphs: location.origin + "/glyphs/{fontstack}/{range}.pbf",
            sources: {
              omt: {
                type: "vector",
                tiles: [location.origin + "/tiles/{z}/{x}/{y}.mvt"],
                maxzoom: 14,
              },
            },
            layers: [
              {
                id: "land",
                type: "background",
                paint: { "background-color": "#f2efe9" },
              },
              {
                id: "city",
                type: "symbol",
                source: "omt",
                "source-layer": "place",
                filter: ["==", ["get", "class"], "city"],
                layout: {
                  "text-field": "BOAB",
                  "text-font": ["Synthetic Sans Regular"],
                  "text-size": 24,
                },
                paint: { "text-color": "#d00000" },
              },
            ],
          },
        }),
      ],
    }),
  ).ready;
  const labelLayer = captions[0]!;
  Object.assign(window, {
    labelStats: () => labelLayer.stats(),
    labelFading: () => labelLayer.fading(performance.now()),
    loopRunning: () => viewer.stats().loop?.running ?? false,
    goSouth: () => viewer.navigation.setCamera(viewCamera(-900)),
    moveDuringPlacement: () =>
      new Promise<{ placements: number; labelPixels: number }>((fulfill) => {
        let stage: "cooling" | "moved" | "back" | "done" = "cooling";
        let visited = labelLayer.stats().placements;
        let previousPlacement = document.timeline.currentTime as number;
        let begin = 0;
        const real = performance.now.bind(performance);
        const prepare = labelLayer.prepare.bind(labelLayer);
        viewer.onFrame(() => {
          const timestamp = document.timeline.currentTime as number;
          const summary = labelLayer.stats();
          if (stage === "cooling") {
            if (summary.placements !== visited) {
              visited = summary.placements;
              previousPlacement = timestamp;
            }
            // Cross the 300 ms placement boundary.
            if (timestamp - previousPlacement < 400) {
              viewer.invalidate();
              return;
            }
            let lastItem = 0;
            labelLayer.prepare = (ctx) => {
              performance.now = () =>
                (lastItem = Math.max(real(), lastItem + 3));
              try {
                prepare(ctx);
              } finally {
                performance.now = real;
              }
            };
            begin = summary.placements;
            stage = "moved";
            viewer.navigation.setCamera(viewCamera(-850));
            return;
          }
          if (stage === "moved") {
            stage = "back";
            viewer.navigation.setCamera(viewCamera(0));
            return;
          }
          if (stage !== "back" || !summary.settled || labelLayer.fading(real()))
            return;
          stage = "done";
          labelLayer.prepare = prepare;
          void viewer.host.readColorPixels().then((bitmap) => {
            let textPixels = 0;
            for (let index = 0; index < bitmap.data.length; index += 4)
              if (isRed(bitmap.data, index)) textPixels++;
            fulfill({
              placements: summary.placements - begin,
              labelPixels: textPixels,
            });
          });
        });
        viewer.invalidate();
      }),
  });
  rootNode.dataset.ready = "true";
};

void runFixture().catch((error) => {
  rootNode.dataset.error = String(error);
});

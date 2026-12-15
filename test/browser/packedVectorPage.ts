import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  vectorBasemap,
} from "tiled-vtkjs/scene";
import { lookAt } from "tiled-vtkjs/webgpu";

const TEST_TILE = { z: 14, x: 2621, y: 6331 };
const coordinates = (u: number, v: number) => {
  const n = 2 ** TEST_TILE.z;
  const mercator = Math.PI * (1 - (2 * (TEST_TILE.y + v / 4096)) / n);
  return {
    lon: ((TEST_TILE.x + u / 4096) / n) * 360 - 180,
    lat: (Math.atan(Math.sinh(mercator)) * 180) / Math.PI,
  };
};

const rootNode = document.documentElement;
const fail = (cause: unknown) => {
  rootNode.dataset.error = String(cause);
};

const runFixture = async () => {
  const baseOrigin = coordinates(1380, 2600);
  const city = coordinates(2100, 1400);
  const RADIANS_PER_DEGREE = 111_320;
  const cityPosition: [number, number, number] = [
    (city.lon - baseOrigin.lon) *
      RADIANS_PER_DEGREE *
      Math.cos((baseOrigin.lat * Math.PI) / 180),
    (city.lat - baseOrigin.lat) * RADIANS_PER_DEGREE,
    0,
  ];
  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrameAt({ ...baseOrigin, height: 0 }),
    initialCamera: lookAt([0, 0, 60], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: [128, 128],
      verticalFov: Math.PI / 3,
      devicePixelRatio: 1,
    }),
    onError: fail,
  });
  const { layer: mapLayer, labels: captions } = await viewer.add(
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
                attribution: "Synthetic Tiles",
              },
            },
            layers: [
              {
                id: "land",
                type: "background",
                paint: { "background-color": "#f2efe9" },
              },
              {
                id: "water",
                type: "fill",
                source: "omt",
                "source-layer": "water",
                paint: { "fill-color": "#3070d0" },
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
  let palette: { water: number[]; land: number[] } | undefined;
  let loading = false;
  viewer.onFrame((_camera, summary) =>
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          loading ||
          rootNode.dataset.result ||
          summary.uploadsPending ||
          viewer.stats().loop?.running ||
          mapLayer.transitioning() ||
          !mapLayer.presentedFrame()?.entries.length ||
          viewer.stats().requests.pending !== 0 ||
          (palette &&
            (!labelLayer.stats().settled ||
              labelLayer.fading(performance.now())))
        )
          return;
        loading = true;
        void viewer.host.readColorPixels().then((bitmap) => {
          loading = false;
          if (!palette) {
            const pixel = (pixelX: number) => {
              const index = (64 * bitmap.width + pixelX) * 4;
              return Array.from(bitmap.data.subarray(index, index + 4));
            };
            palette = { water: pixel(20), land: pixel(110) };
            viewer.navigation.setCamera(
              lookAt(
                [cityPosition[0], cityPosition[1], 400],
                cityPosition,
                [0, 1, 0],
                {
                  viewportCssPx: [128, 128],
                  verticalFov: Math.PI / 3,
                  devicePixelRatio: 1,
                },
              ),
            );
            return;
          }
          let textPixels = 0;
          for (let index = 0; index < bitmap.data.length; index += 4)
            if (
              bitmap.data[index]! > 150 &&
              bitmap.data[index + 1]! < 80 &&
              bitmap.data[index + 2]! < 80
            )
              textPixels++;
          rootNode.dataset.result = JSON.stringify({
            ...palette,
            labelPixels: textPixels,
            attributions: viewer
              .attributions()
              .map(({ text: content }) => content),
          });
          viewer.dispose();
        }, fail);
      }),
    ),
  );
};

void runFixture().catch(fail);

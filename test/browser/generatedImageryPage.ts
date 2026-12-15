import { lookAt } from "../../src/core/sceneCamera";
import { tileParent, type TileId } from "../../src/core/webMercator";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  xyzImagery,
} from "../../src/scene/index";
import type {
  GeneratedImagerySource,
  ImageryPainter,
} from "../../src/surface/imagery";

const viewRect = [320, 240] as const;
const sceneFrame = sceneFrameAt({ lon: 0, lat: 0, height: 0 });
const cameraFor = (height: number) =>
  lookAt([0, 0, height], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: viewRect,
    verticalFov: Math.PI / 3,
    devicePixelRatio: 1,
  });
const wide = cameraFor(2_000_000);
const close = cameraFor(200_000);

const tileColor = ({ z, x, y }: TileId) =>
  [20 + 20 * z, 40 + 60 * (x % 4), 40 + 60 * (y % 4)] as const;

const statusElement = document.body;
const showError = (error: unknown) => {
  statusElement.dataset.error = String(error);
};

const runFixture = async () => {
  const variant = new URLSearchParams(location.search).get("mode");
  let paused = false;
  const blocked = new Set<string>();
  let tilePainters = 0;
  const tilePainter = (): ImageryPainter<TileId> => {
    tilePainters += 1;
    return {
      paint(commandEncoder, target, bitmap) {
        const [r, g, b] = tileColor(bitmap.tile);
        const { z: pixelZ, x: pixelX } = bitmap.tile;
        const first =
          variant !== "mixed" || (pixelZ > 0 && pixelX >= 2 ** (pixelZ - 1))
            ? 1
            : 0;
        commandEncoder
          .beginRenderPass({
            colorAttachments: [
              {
                view: target,
                loadOp: "clear",
                storeOp: "store",
                clearValue: {
                  r: (first * r) / 255,
                  g: (first * g) / 255,
                  b: (first * b) / 255,
                  a: first,
                },
              },
            ],
          })
          .end();
      },
      release() {},
      residentBytes: () => 0,
      dispose() {},
    };
  };
  const procedural: GeneratedImagerySource<TileId> = {
    kind: "generated",
    tileSize: 64,
    maxZoom: 17,
    maximumTiles: 256,
    dataTile: (mapTile) => tileParent(mapTile) ?? mapTile,
    request(mapTile) {
      const keyName = `${mapTile.z}/${mapTile.x}/${mapTile.y}`;
      const waitForResult = paused;
      if (waitForResult) blocked.add(keyName);
      return {
        lane: "decode",
        // Wait outside the queue to preserve free slots.
        canStart: waitForResult ? () => !paused : undefined,
        run() {
          blocked.delete(keyName);
          return { value: mapTile };
        },
      };
    },
    byteLength: () => 64,
    image: (mapTile, testData) => ({
      tile: mapTile,
      size: 64,
      painted: testData,
    }),
    painter: tilePainter,
  };
  const rasterData = xyzImagery({
    url: "/raster/{z}/{x}/{y}.png",
    tileSize: 64,
    maximumTiles: 256,
    maxZoom: 17,
  });

  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrame,
    initialCamera: variant === "mixed" ? close : wide,
    background: [1, 0, 1],
    onError: showError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer: mapLayer } = await viewer.add(
    globe({
      geometry: { segments: 16 },
      maximumZoom: 17,
      imagery: variant === "mixed" ? [rasterData, procedural] : [procedural],
    }),
  ).ready;

  let stage = variant === "mixed" ? "mixed" : "wide";
  let presented = "";
  viewer.onFrame((_camera, summary) =>
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          summary.uploadsPending ||
          viewer.stats().loop?.running ||
          mapLayer.transitioning() ||
          !mapLayer.presentedFrame()?.entries.length ||
          presented === stage
        )
          return;
        const tileRequests = viewer.stats().requests;
        const stableFrame =
          stage === "held"
            ? blocked.size > 0 &&
              tileRequests.active.network + tileRequests.active.decode === 0
            : tileRequests.pending === 0 &&
              (stage !== "recovered" || tilePainters > 1);
        if (!stableFrame) return;
        presented = stage;
        statusElement.dataset.painters = String(tilePainters);
        statusElement.dataset.status = stage;
      }),
    ),
  );
  window.addEventListener("hold-and-zoom", () => {
    paused = true;
    stage = "held";
    viewer.navigation.setCamera(close);
  });
  window.addEventListener("release", () => {
    paused = false;
    stage = "close";
    viewer.invalidate();
  });
  window.addEventListener("lose-device", () => {
    void (async () => {
      const gpuDevice = viewer.host.device();
      if (!gpuDevice) throw new Error("WebGPU device unavailable");
      gpuDevice.destroy();
      await gpuDevice.lost;
      stage = "recovered";
      viewer.host.requestDeviceReset();
      viewer.invalidate();
    })().catch(showError);
  });
};

void runFixture().catch(showError);

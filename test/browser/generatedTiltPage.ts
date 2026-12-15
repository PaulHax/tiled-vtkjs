import { lookAt } from "../../src/core/sceneCamera";
import type { TileId } from "../../src/core/webMercator";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
} from "../../src/scene/index";
import type {
  GeneratedImagerySource,
  ImageryPainter,
} from "../../src/surface/imagery";

const viewRect = [320, 240] as const;
const sceneFrame = sceneFrameAt({ lon: 5, lat: 52, height: 0 });
const TEST_RANGE = 3000;
const TILE_PIXELS = 256;
const MAX_SOURCE_ZOOM = 14;
const query = new URLSearchParams(location.search);
const pitches = (query.get("pitches") ?? "0").split(",").map(Number);

const cameraFor = (pitch: number) => {
  const angle = (pitch * Math.PI) / 180;
  return lookAt(
    [0, -TEST_RANGE * Math.sin(angle), TEST_RANGE * Math.cos(angle)],
    [0, 0, 0],
    [0, 1, 0],
    { viewportCssPx: viewRect, verticalFov: Math.PI / 3, devicePixelRatio: 1 },
  );
};

const styleZoom = (z: number, shown: number) => z + Math.log2(shown / 512);
const ancestorTile = (mapTile: TileId, z: number): TileId => {
  const level = Math.max(0, Math.min(mapTile.z, z));
  const divisor = 2 ** (mapTile.z - level);
  return {
    z: level,
    x: Math.floor(mapTile.x / divisor),
    y: Math.floor(mapTile.y / divisor),
  };
};

type PaintedFrame = { readonly tile: TileId; readonly shown: number };

const statusElement = document.body;
const showError = (error: unknown) => {
  statusElement.dataset.error = String(error);
};

const runFixture = async () => {
  // Paint key format is z/x/y@zoom.
  const paintCalls: string[] = [];
  const tilePainter = (): ImageryPainter<TileId> => ({
    paint(commandEncoder, target, bitmap) {
      const { tile: mapTile, shown: visibleFrame } =
        bitmap.painted as PaintedFrame;
      const zoom = styleZoom(mapTile.z, visibleFrame);
      paintCalls.push(
        `${mapTile.z}/${mapTile.x}/${mapTile.y}@${zoom.toFixed(2)}`,
      );
      commandEncoder
        .beginRenderPass({
          colorAttachments: [
            {
              view: target,
              loadOp: "clear",
              storeOp: "store",
              clearValue: {
                r: (zoom * 10) / 255,
                g: (40 + 50 * (mapTile.x % 4)) / 255,
                b: (40 + 50 * (mapTile.y % 4)) / 255,
                a: 1,
              },
            },
          ],
        })
        .end();
    },
    release() {},
    residentBytes: () => 0,
    dispose() {},
  });
  const procedural: GeneratedImagerySource<TileId> = {
    kind: "generated",
    tileSize: TILE_PIXELS,
    texelUnits: "css",
    maxZoom: 22,
    maximumTiles: 512,
    dataTile: (mapTile, visibleFrame) =>
      ancestorTile(
        mapTile,
        Math.min(
          MAX_SOURCE_ZOOM,
          Math.floor(styleZoom(mapTile.z, visibleFrame)),
        ),
      ),
    request: (mapTile) => ({ lane: "decode", run: () => ({ value: mapTile }) }),
    byteLength: () => 64,
    paintedShown: (mapTile, visibleFrame) =>
      512 *
      2 ** (Math.round(styleZoom(mapTile.z, visibleFrame) * 4) / 4 - mapTile.z),
    image: (mapTile, _data, visibleFrame) => ({
      tile: mapTile,
      size: TILE_PIXELS,
      painted: { tile: mapTile, shown: visibleFrame } satisfies PaintedFrame,
    }),
    painter: tilePainter,
  };

  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrame,
    initialCamera: cameraFor(pitches[0]!),
    background: [1, 0, 1],
    onError: showError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer: mapLayer } = await viewer.add(
    globe({
      geometry: { segments: 16 },
      maximumZoom: 22,
      maximumPatches: 512,
      imagery: [procedural],
    }),
  ).ready;

  let waitUntilStable: (() => void) | undefined;
  viewer.onFrame((_camera, summary) =>
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          !waitUntilStable ||
          summary.uploadsPending ||
          viewer.stats().loop?.running ||
          mapLayer.transitioning() ||
          !mapLayer.presentedFrame()?.entries.length ||
          viewer.stats().requests.pending !== 0
        )
          return;
        const done = waitUntilStable;
        waitUntilStable = undefined;
        done();
      }),
    ),
  );
  const stepCount: string[][] = [];
  const frames: string[] = [];
  const frameImage = async () => {
    const { data: testData } = await viewer.host.readColorPixels();
    let binaryData = "";
    for (const sample of testData) binaryData += String.fromCharCode(sample);
    return btoa(binaryData);
  };
  for (const pitch of pitches) {
    const stableFrame = new Promise<void>((resolve) => {
      waitUntilStable = resolve;
    });
    viewer.navigation.setCamera(cameraFor(pitch));
    viewer.invalidate();
    await stableFrame;
    stepCount.push(paintCalls.splice(0));
    if (stepCount.length === 1 || stepCount.length === pitches.length)
      frames.push(await frameImage());
  }
  statusElement.dataset.result = JSON.stringify({
    steps: stepCount,
    pictures: frames,
  });
};

void runFixture().catch(showError);

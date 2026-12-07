import { IDENTITY } from "../../src/core/mat4";
import { DecodeWorkerPool } from "../../src/tiles3d/decode/pool";
import { createTilesetStream } from "../../src/tiles3d/selection/tilesetStream";
import { lookAt, projectToCssPx } from "../../src/core/sceneCamera";
import {
  createSplatPageLayer,
  type SplatTilePages,
} from "../../src/tiles3d/webgpu/splatPageLayer";
import { createSceneHost } from "../../src/webgpu/sceneHost";

const host = createSceneHost({
  container: document.querySelector<HTMLElement>("#view")!,
  scheduleRender() {},
});
host.renderer.setBackground(16 / 255, 20 / 255, 28 / 255);
const cameraAt = (x: number) =>
  lookAt([x, 0, 2], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: Math.PI / 2,
  });
let camera = cameraAt(0);
host.setCamera(camera);
const splat = (
  id: string,
  x: number,
  color: readonly number[],
): SplatTilePages => ({
  id,
  depth: 1,
  appearance: { eye: [0, 0, 2], sources: [] },
  pages: [
    {
      origin: [x, 0, 0],
      tuples: new Float32Array([
        0,
        0,
        0,
        1,
        0.24,
        0.24,
        0.24,
        0,
        1,
        0,
        0,
        0,
        ...color.map((value) => value / 255),
        1,
      ]),
    },
  ],
});
const left = splat("left", -0.75, [210, 30, 20]);
const right = splat("right", 0.75, [20, 205, 40]);
const endpoint = new URL(location.href).searchParams.get("tileset");
const output = document.querySelector("output")!;
const colors = async () => {
  const { data, width } = await host.readColorPixels();
  const sample = (worldX: number) => {
    const [x, y] = projectToCssPx(camera, [worldX, 0, 0])!;
    const index = (width * Math.floor(y) + Math.floor(x)) * 4;
    return Array.from(data.subarray(index, index + 3)).join(",");
  };
  output.value = sample(-0.75) + " / " + sample(0.75);
};
const layer = createSplatPageLayer({
  renderer: host.renderer,
  device: host.webGpuDevice,
  resources: host.resources,
  initialPages: 1,
  maximumSplats: 6,
  onReady: () => member?.changed(),
  onError: (error) => {
    output.value = String(error);
    console.error(error);
  },
});
const workers =
  endpoint &&
  new DecodeWorkerPool({
    workerUrl: "/decoder/tiles3dDecodeWorker.classic.js",
    size: 1,
    admission: host.memory.admission,
  });
const member =
  endpoint && workers
    ? createTilesetStream({
        endpoint: new URL(endpoint, location.href).href,
        revision: "splat-fixture",
        tilesetToScene: IDENTITY,
        budget: { maxCount: 6 },
        workers,
        resources: host.resources,
        isReady: ({ splat }) => !!splat && layer.ready(splat),
        applyColors: layer.applyColors,
        onError(error) {
          output.value = String(error);
          console.error(error);
        },
      })
    : undefined;
if (member)
  host.addMember(member, layer, ({ wanted, displayed }) =>
    layer.setTiles(
      wanted.flatMap(({ splat }) => (splat ? [splat] : [])),
      displayed.flatMap(({ splat }) => (splat ? [splat] : [])),
    ),
  );
else host.addLayer(layer);

const render = async (tiles: readonly SplatTilePages[]) => {
  const output = document.querySelector("output")!;
  output.value = "Painting";
  await host.ready();
  layer.setTiles(tiles, tiles);
  do {
    await new Promise(requestAnimationFrame);
    host.render({ timestamp: performance.now(), intervalMs: null });
  } while (layer.drawnTiles() !== tiles);
  await colors();
};

const runTileset = async () => {
  await host.ready();
  for (;;) {
    await new Promise(requestAnimationFrame);
    const frame = host.render({
      timestamp: performance.now(),
      intervalMs: null,
    });
    if (frame && layer.drawnTiles().length) await colors();
  }
};

const buttons = document.querySelectorAll("button");
buttons[0]!.onclick = () => {
  void render([left, right]);
};
buttons[1]!.onclick = () => {
  void render([right]);
};
buttons[2]!.onclick = () => {
  host.requestDeviceReset();
  void render([right]);
};
buttons[3]!.onclick = () => {
  camera = cameraAt(-1.5);
  host.setCamera(camera);
};
if (member) void runTileset();
else void render([left]);

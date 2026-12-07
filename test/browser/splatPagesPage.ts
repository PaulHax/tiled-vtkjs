import { IDENTITY } from "../../src/core/mat4";
import { DecodeWorkerPool } from "../../src/tiles3d/decode/pool";
import { createSplatTilesetMember } from "../../src/tiles3d/selection/splatTilesetMember";
import { lookAt } from "../../src/core/sceneCamera";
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
host.setCamera(
  lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: Math.PI / 2,
  }),
);
const splat = (
  id: string,
  x: number,
  color: readonly number[],
): SplatTilePages => ({
  id,
  depth: 1,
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
  const sample = (x: number) =>
    Array.from(
      data.subarray((width * 64 + x) * 4, (width * 64 + x) * 4 + 3),
    ).join(",");
  output.value = sample(40) + " / " + sample(88);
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
    admission: host.memory.admission,
  });
const member =
  endpoint && workers
    ? createSplatTilesetMember({
        endpoint: new URL(endpoint, location.href).href,
        revision: "splat-fixture",
        tilesetToScene: IDENTITY,
        budget: { maxCount: 6 },
        workers,
        resources: host.resources,
        isReady: layer.ready,
        onError(error) {
          output.value = String(error);
          console.error(error);
        },
      })
    : undefined;
if (member)
  host.addMember(member, layer, ({ wanted, displayed }) =>
    layer.setTiles(wanted, displayed),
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
if (member) void runTileset();
else void render([left]);

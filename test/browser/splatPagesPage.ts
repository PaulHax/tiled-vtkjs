import { IDENTITY } from "../../src/core/mat4";
import { DecodeWorkerPool } from "../../src/tiles3d/decode/pool";
import { createTilesetStream } from "../../src/tiles3d/selection/tilesetStream";
import { lookAt, projectToCssPx } from "../../src/core/sceneCamera";
import {
  createSplatPageLayer,
  SPLAT_RENDERER_PAGE_BYTES,
  type SplatTilePages,
} from "../../src/tiles3d/webgpu/splatPageLayer";
import { createSceneHost } from "../../src/webgpu/sceneHost";

const params = new URL(location.href).searchParams;
const endpoint = params.get("tileset");
const sort = params.get("sort");
const host = createSceneHost({
  translucency: sort ? "source-over" : undefined,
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
  z = 0,
): SplatTilePages => ({
  id,
  depth: 1,
  bounds: { min: [x, 0, z], max: [x, 0, z] },
  coverageCutoff: 0.5,
  appearance: { eye: [0, 0, 2], sources: [] },
  pages: [
    {
      origin: [x, 0, z],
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
const output = document.querySelector("output")!;
const samples = async () => {
  const { data, width } = await host.readColorPixels();
  const sample = (worldX: number) => {
    const [x, y] = projectToCssPx(camera, [worldX, 0, 0])!;
    const index = (width * Math.floor(y) + Math.floor(x)) * 4;
    return Array.from(data.subarray(index, index + 3)).join(",");
  };
  return sort ? sample(0) : sample(-0.75) + " / " + sample(0.75);
};
const colors = async () => {
  output.value = await samples();
};
const layer = createSplatPageLayer({
  renderer: host.renderer,
  device: host.webGpuDevice,
  resources: host.resources,
  initialPages: 1,
  maximumSplats: 6,
  quality: { keyBits: sort?.startsWith("compact") ? 16 : "exact" },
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
        rendererBytes: ({ splat }) =>
          (splat?.pages.length ?? 0) * SPLAT_RENDERER_PAGE_BYTES,
        applyColors: layer.applyColors,
        splatCoverageCutoff: layer.coverageCutoff,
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

const render = async (tiles: readonly SplatTilePages[], timestamp?: number) => {
  const output = document.querySelector("output")!;
  output.value = "Painting";
  await host.ready();
  layer.setTiles(tiles, tiles);
  do {
    await new Promise(requestAnimationFrame);
    host.render({
      timestamp: timestamp ?? performance.now(),
      intervalMs: null,
    });
  } while (layer.drawnTiles() !== tiles);
  if (timestamp === undefined) await colors();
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
const sampleReplacement = async () => {
  const parent = splat("root", 0, [210, 30, 20]);
  const child = splat("root/0", 0, [20, 205, 40]);
  await render([parent], 1000);
  const before = await samples();
  await render([child], 2000);
  host.render({ timestamp: 2040, intervalMs: null });
  const during = await samples();
  host.render({ timestamp: 2300, intervalMs: null });
  output.value = [before, during, await samples()].join(" / ");
};

const sampleInterruptedReplacement = async () => {
  const parent = splat("root", 0, [210, 0, 0]);
  const child = splat("root/0", 0, [0, 205, 0]);
  const grandchild = splat("root/0/0", 0, [0, 0, 210]);
  await render([parent], 1000);
  await render([child], 2000);
  host.render({ timestamp: 2050, intervalMs: null });
  await render([grandchild], 2060);
  host.render({ timestamp: 2110, intervalMs: null });
  const during = await samples();
  host.render({ timestamp: 2300, intervalMs: null });
  const stableFrame = await samples();
  await render([], 3000);
  await render([grandchild], 4000);
  output.value = [during, stableFrame, await samples()].join(" / ");
};

const sampleNewSibling = async () => {
  const parent = splat("root", 0, [210, 0, 0]);
  const leftChild = splat("root/0", -0.9, [0, 205, 0]);
  const centerChild = splat("root/1", 0, [0, 0, 210]);
  await render([parent], 1000);
  await render([leftChild], 2000);
  // At 115 ms the parent still exists but its peak opacity is below 1/255.
  await render([leftChild, centerChild], 2115);
  const first = await samples();
  host.render({ timestamp: 2300, intervalMs: null });
  output.value = [first, await samples()].join(" / ");
};

const sampleScratchReuse = async () => {
  const full = (id: string, color: readonly number[]): SplatTilePages => {
    const tile = splat(id, 0, color);
    const [page] = tile.pages;
    const tuple = page!.tuples;
    const tuples = new Float32Array(6 * tuple.length);
    for (let i = 0; i < 6; i++) tuples.set(tuple, i * tuple.length);
    return { ...tile, pages: [{ origin: page!.origin, tuples }] };
  };
  const parent = full("root", [210, 0, 0]);
  const child = full("root/0", [0, 205, 0]);
  await render([parent], 1000);
  await render([child], 2000);
  host.render({ timestamp: 2300, intervalMs: null });
  const settled = await samples();
  await render([parent], 3000);
  host.render({ timestamp: 3300, intervalMs: null });
  output.value = [settled, await samples()].join(" / ");
};

const sampleCrossing = async () => {
  const a = splat("a", -0.1, [210, 0, 0]);
  const b = splat("b", 0.1, [0, 0, 210]);
  host.beginInteraction();
  host.setCamera(cameraAt(-0.004));
  await render([a, b], 1000);
  const leftView = await samples();
  host.setCamera(cameraAt(0.004));
  host.render({ timestamp: 1016, intervalMs: 16 });
  const rightView = await samples();
  host.endInteraction();
  output.value = [leftView, rightView].join(" / ");
};

const sampleIndependentFades = async () => {
  const parent = splat("a", 0, [210, 0, 0]);
  const child = splat("a/0", 0, [0, 205, 0]);
  const other = splat("b", 1, [0, 0, 210]);
  const otherChild = splat("b/0", 1, [0, 0, 210]);
  await render([parent, other], 1000);
  await render([child, other], 2000);
  await render([child, otherChild], 2060);
  host.render({ timestamp: 2120, intervalMs: null });
  const atDeadline = await samples();
  host.render({ timestamp: 2300, intervalMs: null });
  output.value = [atDeadline, await samples()].join(" / ");
};

if (member) void runTileset();
else if (sort === "compact-independent") void sampleIndependentFades();
else if (sort === "compact-crossing") void sampleCrossing();
else if (sort === "compact-sibling") void sampleNewSibling();
else if (sort === "scratch") void sampleScratchReuse();
else if (sort === "fade") void sampleReplacement();
else if (sort === "interrupt") void sampleInterruptedReplacement();
else if (sort) {
  const overlap = [
    splat("near", 0, [210, 30, 20]),
    splat("far", 0, [20, 40, 210], -2),
  ];
  void render(sort.endsWith("reversed") ? overlap.reverse() : overlap);
} else void render([left]);

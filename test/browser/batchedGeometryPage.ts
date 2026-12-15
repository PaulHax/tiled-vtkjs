import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import { geodeticFromDegrees } from "../../src/core/ellipsoid";
import { createSceneFrame } from "../../src/core/sceneFrame";
import { lookAt } from "../../src/core/sceneCamera";
import { ROOT_KEY } from "../../src/points/octree";
import type { TileSource } from "../../src/points/tileSource";
import { addPagedPointCloud } from "../../src/points/webgpu/pointScene";
import { createStreamingScene } from "../../src/scene/createStreamingScene";
import { newTileMeshMapper } from "../../src/tiles3d/webgpu/tileMeshMapper";
import {
  createTileMeshStorage,
  VERTEX_STRIDE,
} from "../../src/tiles3d/webgpu/tileMeshStorage";

const pointScene = location.search === "?points";
const center = pointScene
  ? ([0, 0, 0] as const)
  : ([3_000_000.123, 1_000_000.456, 5_000_000.789] as const);
const resultElement = document.querySelector("output")!;
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: createSceneFrame(geodeticFromDegrees(0, 0, 0)),
  budgets: { points: 1 },
  initialCamera: lookAt(
    [center[0], center[1], center[2] + 2],
    center,
    [0, 1, 0],
    {
      viewportCssPx: [128, 128],
      verticalFov: Math.PI / 2,
    },
  ),
  onError: (error) => console.error(error),
});
await viewer.ready();
const { host } = viewer;
host.renderer.setBackground(0.04, 0.05, 0.07);

const label = (image: ImageData, x: number, y: number) => {
  const i = (y * image.width + x) * 4;
  const [red, green] = image.data.subarray(i, i + 2);
  if (red! > 120 && green! < 100) return "red";
  if (green! > 120 && red! < 100) return "green";
  return "background";
};

if (pointScene) {
  const source = (x: number, rgb: number[]): TileSource => ({
    metadata: () => ({ pointCount: 1 }),
    async nodes() {
      return [
        {
          key: ROOT_KEY,
          pointCount: 1,
          spacing: 1,
          bounds: {
            min: [x - 0.1, -0.1, -0.1],
            max: [x + 0.1, 0.1, 0.1],
          },
        },
      ];
    },
    async loadTile() {
      return {
        pointCount: 1,
        positions: new Float32Array([0, 0, 0]),
        origin: [x, 0, 0],
        rgb: Uint8Array.from(rgb),
      };
    },
  });
  const red = addPagedPointCloud(host, {
    id: "red",
    source: source(-0.75, [250, 10, 10]),
    presentation: { mode: "fixed", diameterCssPx: 7 },
  });
  addPagedPointCloud(host, {
    id: "green",
    source: source(0.75, [10, 240, 10]),
    presentation: { mode: "fixed", diameterCssPx: 7 },
  });
  document.querySelector("button")!.onclick = () => red.setPointBudget(2);
  viewer.onFrame(() => {
    void host.readColorPixels().then((image) => {
      resultElement.value = label(image, 40, 64) + " / " + label(image, 88, 64);
    });
  });
} else {
  await host.ready();
  const storage = createTileMeshStorage(host.device()!);
  const mapper = newTileMeshMapper({ shading: "id" });
  mapper.setStorage(storage);
  const actor = vtkActor.newInstance();
  actor.setMapper(mapper);
  host.renderer.addActor(actor);

  const vertices = new Uint8Array(4 * VERTEX_STRIDE);
  const floats = new Float32Array(vertices.buffer);
  const layout = [
    [-0.7, -0.7],
    [0.7, -0.7],
    [0.7, 0.7],
    [-0.7, 0.7],
  ] as const;
  layout.forEach(([x, y], i) => {
    floats.set([x, y, 0], i * (VERTEX_STRIDE / 4));
    vertices[i * VERTEX_STRIDE + 14] = 127;
    vertices.fill(255, i * VERTEX_STRIDE + 24, i * VERTEX_STRIDE + 28);
  });
  for (const [fade, rgba] of [
    [0.5, [1, 0, 0, 1]],
    [-0.5, [0, 1, 0, 1]],
  ] as const) {
    const range = storage.allocate(4, 6);
    storage.writeGeometry(range, vertices, new Uint32Array([0, 1, 2, 0, 2, 3]));
    storage.row(range, { origin: center, fade, rgba });
    storage.show(range);
  }
  viewer.onFrame(() => {
    void host.readColorPixels().then((image) => {
      const colors = new Set<string>();
      for (let y = 57; y < 69; y += 1)
        for (let x = 57; x < 69; x += 1) colors.add(label(image, x, y));
      resultElement.value =
        colors.has("red") && colors.has("green") && !colors.has("background")
          ? "red and green, complete coverage"
          : [...colors].join(", ");
    });
  });
}
viewer.invalidate();

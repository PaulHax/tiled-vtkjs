import { inspectTileset } from "tiled-vtkjs/tiles3d";
import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt, projectToCssPx, type Vec3 } from "tiled-vtkjs/webgpu";

const camera = lookAt([0, 0, 8], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: [320, 280],
  verticalFov: Math.PI / 3,
});

const parentElement = document.querySelector("main")!;
const showError = (cause: unknown) => {
  const label = document.createElement("p");
  label.setAttribute("role", "alert");
  label.textContent = cause instanceof Error ? cause.message : String(cause);
  document.body.append(label);
};
const viewer = createStreamingScene({
  container: parentElement,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera: camera,
  assets: decodeAssets({
    tilesetWorker: new URL("/worker.js", location.href).href,
  }),
  background: [0, 0, 0],
  onError: showError,
});
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const cssPx = (position: Vec3) => {
  const pixel = projectToCssPx(camera, position);
  if (pixel === null) throw new Error(`${position} falls outside the viewport`);
  return pixel;
};
const member = await viewer.add(
  tileset3d({
    url: "/fixture/tileset.json",
    tilesetToScene: identity,
    maximumScreenSpaceErrorPx: 1,
    onError: showError,
  }),
).ready;

window.generalImplicitScene = {
  async inspect() {
    return inspectTileset({
      url: "/fixture/tileset.json",
      workerUrl: new URL("/worker.js", location.href),
    });
  },
  pixels: (vertices) => vertices.map(cssPx),
  picked: (points) => {
    const vertexPositions = points.map(cssPx);
    return new Promise((resolve) => {
      const check = () => {
        const hits = vertexPositions.map(([x, y]) => member.pick(camera, x, y));
        if (!hits.every((hit) => hit?.status === "hit")) return;
        remove();
        resolve(hits.map(({ scenePoint }) => scenePoint));
      };
      const remove = viewer.onFrame(check);
      check();
    });
  },
};

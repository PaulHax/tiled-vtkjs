import { inspectTileset } from "tiled-vtkjs/tiles3d";
import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt, projectToCssPx } from "tiled-vtkjs/webgpu";

const camera = lookAt([0, 0, 8], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: [320, 280],
  verticalFov: Math.PI / 3,
});

const container = document.querySelector("main");
const reportError = (error) => {
  const label = document.createElement("p");
  label.setAttribute("role", "alert");
  label.textContent = error.message;
  document.body.append(label);
};
const scene = await createStreamingScene({
  container,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera: camera,
  assets: decodeAssets({
    tilesetWorker: new URL("/worker.js", location.href).href,
  }),
  background: [0, 0, 0],
  onError: reportError,
});
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const member = await scene.add(
  tileset3d({
    url: "/fixture/tileset.json",
    tilesetToScene: identity,
    maximumErrorCssPx: 1,
    onError: reportError,
  }),
).ready;

window.generalImplicitScene = {
  async inspect() {
    return inspectTileset({
      url: "/fixture/tileset.json",
      workerUrl: new URL("/worker.js", location.href),
    });
  },
  pixels: (points) => points.map((point) => projectToCssPx(camera, point)),
  picked: (points) => {
    const positions = points.map((point) => projectToCssPx(camera, point));
    return new Promise((resolve) => {
      const check = () => {
        const hits = positions.map(([x, y]) => member.pick(camera, x, y));
        if (!hits.every((hit) => hit?.status === "hit")) return;
        remove();
        resolve(hits.map(({ scenePoint }) => scenePoint));
      };
      const remove = scene.onFrame(check);
      check();
    });
  },
};

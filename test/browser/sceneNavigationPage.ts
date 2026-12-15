import { createStreamingScene, globe, sceneFrameAt } from "tiled-vtkjs/scene";
import { lookAt } from "tiled-vtkjs/webgpu";

const renderCanvas = document.querySelector("canvas")!;
const dimension = [
  renderCanvas.clientWidth,
  renderCanvas.clientHeight,
] as const;
const fieldOfView = Math.PI / 4;
const height = dimension[1] / (2 * Math.tan(fieldOfView / 2));
const viewer = createStreamingScene({
  canvas: renderCanvas,
  frame: sceneFrameAt({ lon: 5, lat: 45, height: 0 }),
  initialCamera: lookAt([0, 0, height], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: dimension,
    verticalFov: fieldOfView,
  }),
});
await viewer.add(globe({})).ready;
const chart = document.createElement("canvas");
chart.width = chart.height = 360;
const paintSpec = chart.getContext("2d")!;
paintSpec.fillStyle = "#252830";
paintSpec.fillRect(0, 0, 360, 360);
for (const [x, y, color] of [
  [180, 180, "#ff0000"],
  [225, 180, "#00ff00"],
  [135, 180, "#0000ff"],
  [180, 135, "#ffff00"],
  [180, 225, "#ff00ff"],
] as const) {
  paintSpec.fillStyle = color;
  paintSpec.fillRect(x - 3, y - 3, 6, 6);
}
viewer.addProjectedImage({
  source: chart,
  worldToClip: [1 / 180, 0, 0, 0, 0, 1 / 180, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
});

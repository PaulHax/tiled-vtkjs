import { decodeAssets } from "../../src/assets/index";
import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";

const resultElement = document.querySelector("output")!;
const vertices = Number(new URLSearchParams(location.search).get("points"));
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  background: [0, 0, 0],
  initialCamera: lookAt([120, 220, 140], [120, 220, 70], [0, 1, 0], {
    viewportCssPx: [128, 128],
  }),
  budgets: { points: vertices },
  assets: decodeAssets({
    base: new URL("../dist/", location.href),
    copcWorker: new URL("worker.js", location.href).href,
  }),
  onError(cause) {
    resultElement.dataset.error = String(cause);
  },
});
window.addEventListener("pagehide", () => viewer.dispose());
const member = await viewer.add(
  copcPointCloud({
    url: new URL("/multipage.copc.laz", location.href).href,
    errorTarget: 0.5,
  }),
).ready;
resultElement.dataset.budget = String(member.stats().requestedPointBudget);

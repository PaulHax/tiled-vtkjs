import { decodeAssets } from "../../src/assets/index";
import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";

const pointCloud = new URL("/multipage.copc.laz", location.href).href;
// Network arrival can reorder requests.
const sentRequests: string[] = [];
const rangeListeners = new Set<() => void>();
const originalFetch = window.fetch;
window.fetch = (sourceData, init) => {
  const url =
    sourceData instanceof Request ? sourceData.url : String(sourceData);
  if (url === pointCloud) {
    sentRequests.push(new Headers(init?.headers).get("range") ?? "");
    for (const wake of rangeListeners) wake();
  }
  return originalFetch(sourceData, init);
};

const resultElement = document.querySelector("output")!;
const reportedErrors: string[] = [];
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  background: [0, 0, 0],
  initialCamera: lookAt([120, 220, 140], [120, 220, 70], [0, 1, 0], {
    viewportCssPx: [128, 128],
  }),
  assets: decodeAssets({
    base: new URL("../dist/", location.href),
    copcWorker: new URL("worker.js", location.href).href,
  }),
  onError(cause) {
    reportedErrors.push(String(cause));
    resultElement.dataset.error = reportedErrors.join("\n");
  },
});
const member = await viewer.add(
  copcPointCloud({ url: pointCloud, errorTarget: 0.5 }),
).ready;
viewer.onFrame(() => {
  const { loadPending, renderer: sceneRenderer } = member.stats();
  if (sceneRenderer.drawnPoints > 0) resultElement.dataset.drawn = "true";
  if (!loadPending)
    resultElement.dataset.points = String(sceneRenderer.drawnPoints);
});

Object.assign(window, {
  copcRequests: {
    issuedStarting(lineStarts: readonly number[]) {
      const match = () =>
        sentRequests.some((interval) =>
          lineStarts.includes(Number(interval.slice(6).split("-")[0])),
        );
      return new Promise<string[]>((fulfill) => {
        const validate = () => {
          if (!match()) return;
          rangeListeners.delete(validate);
          fulfill([...sentRequests]);
        };
        rangeListeners.add(validate);
        validate();
      });
    },
  },
});
resultElement.dataset.ready = "true";

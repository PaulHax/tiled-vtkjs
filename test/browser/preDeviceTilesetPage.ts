import { decodeAssets } from "../../src/assets/index";
import { lookAt } from "../../src/core/sceneCamera";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";

const statusElement = document.body;
const showError = (error: unknown) => {
  statusElement.dataset.error = String(error);
};

const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera: lookAt([0, 0, 60], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    devicePixelRatio: 1,
  }),
  background: [0, 0, 0],
  assets: decodeAssets({ base: new URL("/dist/", location.href) }),
  onError: showError,
});
window.addEventListener("pagehide", () => viewer.dispose());
const tileSet = viewer.add(
  tileset3d({
    url: new URL("/tiles/ktx2.json", location.href).href,
    tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  }),
  "ktx2",
);

const waitUntilStable = async () => {
  const member = await tileSet.ready;
  await viewer.ready();
  viewer.onFrame((_camera, summary) => {
    const stats = viewer.stats();
    if (
      summary.uploadsPending ||
      member.stats().renderer.drawnTiles === 0 ||
      stats.requests.pending !== 0
    )
      return;
    statusElement.dataset.settled = JSON.stringify(stats.cacheBytesByMember);
  });
  viewer.invalidate();
};

void waitUntilStable().catch(showError);

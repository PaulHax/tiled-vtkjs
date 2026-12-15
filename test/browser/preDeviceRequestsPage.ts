import { lookAt } from "../../src/core/sceneCamera";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  xyzImagery,
} from "../../src/scene/index";

const viewRect = [320, 200] as const;
const statusElement = document.body;
const showError = (error: unknown) => {
  statusElement.dataset.error = String(error);
};

const viewer = createStreamingScene({
  canvas: document.querySelector("canvas")!,
  frame: sceneFrameAt({ lon: 5.81726784, lat: 49.81813822, height: 0 }),
  initialCamera: lookAt([0, -250, 1000], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: viewRect,
    verticalFov: Math.PI / 4,
    devicePixelRatio: 1,
  }),
  background: [1, 0, 1],
  onError: showError,
});
window.addEventListener("pagehide", () => viewer.dispose());
Object.assign(window, {
  requestDeviceReset: () => viewer.host.requestDeviceReset(),
  disposeScene: () => viewer.dispose(),
  readyOutcome: () =>
    viewer.ready().then(
      () => "resolved",
      (cause: unknown) => (cause instanceof Error ? cause.name : String(cause)),
    ),
});
const empty = new URLSearchParams(location.search).get("content") === "none";
const basemap = empty
  ? undefined
  : viewer.add(
      globe({
        geometry: { segments: 16 },
        terrain: terrainRgb({
          url: "/terrain/{z}/{x}/{y}.png",
          encoding: "terrarium",
          maxZoom: 12,
          minimumHeight: -50,
          maximumHeight: 200,
        }),
        imagery: [xyzImagery({ url: "/imagery/{z}/{x}/{y}.png", maxZoom: 16 })],
      }),
    );

const animationFrames = (total: number) =>
  new Promise<void>((fulfill) => {
    const step = (left: number) =>
      left ? requestAnimationFrame(() => step(left - 1)) : fulfill();
    step(total);
  });
(
  window as unknown as {
    ticksAcross: (renderedFrames: number) => Promise<number>;
  }
).ticksAcross = async (renderedFrames) => {
  await animationFrames(1);
  const initial = viewer.stats().loop.ticks;
  await animationFrames(renderedFrames);
  return viewer.stats().loop.ticks - initial;
};

const waitUntilStable = async () => {
  await viewer.ready();
  statusElement.dataset.device = "ready";
  if (!basemap) return;
  const { member, layer: mapLayer } = await basemap.ready;
  viewer.onFrame((_camera, summary) => {
    if (
      summary.uploadsPending ||
      mapLayer.transitioning() ||
      !mapLayer.presentedFrame()?.entries.length ||
      member.workInputs().work.operations > 0 ||
      viewer.stats().requests.pending !== 0
    )
      return;
    statusElement.dataset.settled = String(summary.frame);
  });
  viewer.invalidate();
};

void waitUntilStable().catch(showError);

import { lookAt } from "../../src/core/sceneCamera";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  xyzImagery,
} from "../../src/scene/index";

// Manual frames order network and device events.
const inFlight = new Map<number, FrameRequestCallback>();
let nextId = 1;
let requested = Promise.withResolvers<void>();
window.requestAnimationFrame = (onComplete) => {
  inFlight.set(nextId, onComplete);
  requested.resolve();
  return nextId++;
};
window.cancelAnimationFrame = (resource) => {
  inFlight.delete(resource);
};

let timeMs = 0;
const advanceFrame = async () => {
  if (!inFlight.size) await requested.promise;
  requested = Promise.withResolvers<void>();
  const callbacks = [...inFlight.values()];
  inFlight.clear();
  timeMs += 1000 / 60;
  for (const onComplete of callbacks) onComplete(timeMs);
};

/** Flush queued tasks before reading results. */
const runNextTask = () =>
  new Promise<void>((fulfill) => {
    const component = new MessageChannel();
    component.port1.onmessage = () => {
      component.port1.close();
      fulfill();
    };
    component.port2.postMessage(null);
  });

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
const basemap = viewer.add(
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
let onScreen = 0;
viewer.onFrame(() => {
  onScreen += 1;
});

const runFixture = async () => {
  const { member, layer: mapLayer } = await basemap.ready;
  const decodedData = () => {
    const { active, pending: queued } = viewer.stats().requests;
    const { drawn: visible, rasterLayers } = member.drawSet();
    return (
      !queued &&
      !active.network &&
      !active.decode &&
      member.workInputs().work.operations === 0 &&
      visible.length > 0 &&
      (rasterLayers[0]?.length ?? 0) > 0
    );
  };
  while (!decodedData()) await runNextTask();
  statusElement.dataset.decoded = String(
    !viewer.host.device() && onScreen === 0,
  );

  await viewer.ready();
  while (!onScreen) await advanceFrame();
  await viewer.host.device()!.queue.onSubmittedWorkDone();
  const { data: testData } = await viewer.host.readColorPixels();
  let backdrop = 0;
  for (let index = 0; index < testData.length; index += 4)
    if (
      testData[index]! > 240 &&
      testData[index + 1]! < 16 &&
      testData[index + 2]! > 240
    )
      backdrop += 1;
  statusElement.dataset.drawn = String(
    mapLayer.presentedFrame()?.entries.length ?? 0,
  );
  statusElement.dataset.background = String(backdrop);
};

void runFixture().catch(showError);

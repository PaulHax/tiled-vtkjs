import { lookAt } from "../../src/core/sceneCamera";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  xyzImagery,
} from "../../src/scene/index";

const viewport = [480, 300] as const;
const frame = sceneFrameAt({ lon: 5.81726784, lat: 49.81813822, height: 0 });
const cameraAt = (distance: number) =>
  lookAt([0, -distance, distance / 8], [0, 0, 0], [0, 0, 1], {
    viewportCssPx: viewport,
    verticalFov: Math.PI / 3,
    devicePixelRatio: 1,
  });
const close = cameraAt(90);
const wide = cameraAt(960);

const run = async () => {
  const reportError = (error: unknown) => {
    document.body.dataset.error = String(error);
  };
  const source = (name: string) =>
    xyzImagery({
      url: `/${name}/{z}/{x}/{y}.png`,
      tileSize: 64,
      maximumTiles: 256,
      maxZoom: 17,
    });
  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame,
    initialCamera: wide,
    background: [1, 0, 1],
    onError: reportError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer, setImagery } = await viewer.add(
    globe({
      geometry: { segments: 16 },
      maximumPatches: 32,
      maximumZoom: 17,
      imagery: [source("seed")],
    }),
  ).ready;
  let phase = "seed";
  let imageryHeld = false;
  const publish = (status: string) => {
    document.body.dataset.stats = JSON.stringify(layer.stats());
    document.body.dataset.status = status;
  };
  viewer.onFrame((_camera, report) => {
    if (
      report.uploadsPending ||
      layer.transitioning() ||
      !layer.presentedFrame()?.entries.length
    )
      return;
    if (phase === "wide") {
      if (imageryHeld) publish(phase);
    } else if (!viewer.stats().requests.pending) {
      publish(phase);
    }
  });
  window.addEventListener("visit-close-camera", () => {
    phase = "close";
    setImagery(0, source("imagery"));
    viewer.navigation.setCamera(close);
  });
  document.querySelector("button")!.addEventListener("click", () => {
    phase = "wide";
    viewer.navigation.setCamera(wide);
  });
  window.addEventListener("imagery-held", () => {
    imageryHeld = true;
    viewer.invalidate();
  });
  window.addEventListener("imagery-released", () => {
    phase = "released";
    viewer.invalidate();
  });
};

void run().catch((error: unknown) => {
  document.body.dataset.error = String(error);
});

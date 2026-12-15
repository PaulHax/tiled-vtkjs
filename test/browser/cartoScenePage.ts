import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  vectorBasemap,
} from "../../src/scene/index";
import { VIEW, origin } from "./cartoSceneFixture";

const statusElement = document.body;
const showError = (cause: unknown) => {
  statusElement.dataset.error = String(
    cause instanceof Error ? (cause.stack ?? cause.message) : cause,
  );
};

const runFixture = async () => {
  const viewer = createStreamingScene({
    canvas: document.querySelector("canvas")!,
    frame: sceneFrameAt({ ...origin, height: 0 }),
    initialCamera: VIEW,
    background: [1, 0, 1],
    onError: showError,
  });
  window.addEventListener("pagehide", () => viewer.dispose());
  const { layer: mapLayer, labels: captions } = await viewer.add(
    globe({
      geometry: { segments: 32 },
      maximumZoom: 18,
      imagery: [
        vectorBasemap({
          style: location.origin + "/vector/carto/style.json",
          texelUnits: "css",
        }),
      ],
    }),
  ).ready;
  const labelLayer = captions[0]!;
  let ready = false;
  const validate = () => {
    if (
      ready ||
      viewer.stats().loop?.running ||
      viewer.stats().requests.pending !== 0 ||
      !mapLayer.presentedFrame()?.entries.length ||
      !labelLayer.stats().settled ||
      labelLayer.fading(performance.now())
    )
      return;
    ready = true;
    statusElement.dataset.unsupported = JSON.stringify(
      viewer.stats().unsupportedStyleFeatures,
    );
    statusElement.dataset.attributions = JSON.stringify(viewer.attributions());
    statusElement.dataset.status = "ready";
  };
  viewer.onFrame(() => queueMicrotask(() => requestAnimationFrame(validate)));
  viewer.invalidate();
};

void runFixture().catch(showError);

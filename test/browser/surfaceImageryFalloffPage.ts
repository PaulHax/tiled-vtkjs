import { createTestSurface } from "./surfaceFixturePage";
import {
  createSceneFrame,
  geodeticFromDegrees,
  lookAt,
  sceneToGeodetic,
} from "../../src/webgpu";

const viewRect = [192, 128] as const;
const sceneFrame = createSceneFrame(geodeticFromDegrees(5, 52, 0));
const query = new URLSearchParams(location.search);
const falloff = Number(query.get("falloff"));
const history = query.get("history");

const oblique = (eastward: number, cameraHeight: number) =>
  lookAt(
    [eastward, -cameraHeight * Math.tan((72 * Math.PI) / 180), cameraHeight],
    [eastward, 0, 0],
    [0, 0, 1],
    { viewportCssPx: viewRect, verticalFov: Math.PI / 3 },
  );

const runFixture = async () => {
  const {
    host: viewHost,
    member,
    scheduleCount,
    layer,
  } = createTestSurface(sceneFrame, {
    farImageryFalloff: falloff,
    minZoom: query.has("minZoom") ? Number(query.get("minZoom")) : undefined,
  });

  const waitUntilStable = async () => {
    for (;;) {
      const before = scheduleCount();
      await viewHost.ready();
      const summary = viewHost.render({
        timestamp: performance.now(),
        intervalMs: null,
      });
      if (
        summary?.uploadsPending === false &&
        !member.workInputs().work.operations &&
        before === scheduleCount()
      )
        return;
      await new Promise(requestAnimationFrame);
    }
  };
  try {
    if (history === "zoom") {
      viewHost.setCamera(oblique(0, 400));
      await waitUntilStable();
    }
    if (history === "pan") {
      viewHost.setCamera(oblique(6000, 1500));
      await waitUntilStable();
    }
    viewHost.setCamera(oblique(0, 1500));
    await waitUntilStable();
    const { data: testData, width, height } = await viewHost.readColorPixels();
    let binaryData = "";
    for (const sample of testData) binaryData += String.fromCharCode(sample);
    const elevations = [];
    for (let y = 36; y < viewRect[1]; y += 8)
      for (let x = 8; x < viewRect[0]; x += 16) {
        const intersection = layer.pick(x, y);
        elevations.push(
          intersection
            ? Math.round(
                sceneToGeodetic(sceneFrame, intersection.scenePoint).height,
              )
            : null,
        );
      }
    return { width, height, rgba: btoa(binaryData), heights: elevations };
  } finally {
    viewHost.dispose();
  }
};

runFixture().then(
  (observed) => {
    document.body.dataset.result = JSON.stringify(observed);
  },
  (cause) => {
    document.body.dataset.error = String(cause);
  },
);

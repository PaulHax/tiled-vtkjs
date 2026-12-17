import { createTestSurface, countBackground } from "./surfaceFixturePage";
import {
  createSceneFrame,
  geodeticFromDegrees,
  lookAt,
} from "../../src/webgpu";

const viewRect = [192, 128] as const;
const testCase = new URLSearchParams(location.search).get("scenario");

const sceneFrame = createSceneFrame(
  testCase === "polar"
    ? geodeticFromDegrees(22.5, 66.51326044311186, 0)
    : geodeticFromDegrees(5, 52, 0),
);

const sceneView = (east: number, height: number) =>
  lookAt([east, -height, height], [east, 0, 0], [0, 0, 1], {
    viewportCssPx: viewRect,
    verticalFov: Math.PI / 3,
  });

const moves: Record<string, (step: number) => ReturnType<typeof sceneView>> = {
  polar: (step) =>
    lookAt([0, (step - 0.5) * 180000, 90000], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: viewRect,
      verticalFov: 0.39,
    }),
  "zoom-in": (step) => sceneView(0, 3000 * 0.1 ** step),
  "zoom-out": (step) => sceneView(0, 300 * 10 ** step),
  pan: (step) => sceneView(4000 * step, 1000),
  turn: (step) => {
    const angle = Math.PI * step;
    return lookAt(
      [1000 * Math.sin(angle), -1000 * Math.cos(angle), 1000],
      [0, 0, 0],
      [0, 0, 1],
      { viewportCssPx: viewRect, verticalFov: Math.PI / 3 },
    );
  },
};

const runFixture = async () => {
  const {
    host: viewHost,
    member,
    scheduleCount,
  } = createTestSurface(sceneFrame);

  let coverage = false;
  let holes = 0;
  let fullDetail = 0;
  let renderedFrames = 0;
  const render = async () => {
    await viewHost.ready();
    const summary = viewHost.render({
      timestamp: performance.now(),
      intervalMs: null,
    });
    renderedFrames += 1;
    const { data: testData } = await viewHost.readColorPixels();
    if (testCase === "startup") {
      // Count pixels that reached the source ceiling at level 15.
      let sharpPixels = 0;
      for (let offset = 0; offset < testData.length; offset += 4)
        if (Math.abs(testData[offset]! - (16 + 14 * 15)) < 7) sharpPixels++;
      fullDetail = sharpPixels / (testData.length / 4);
    }
    const background = countBackground(testData);
    if (!background) coverage = true;
    if (coverage) holes += background;

    return summary;
  };
  const waitUntilStable = async () => {
    for (;;) {
      const before = scheduleCount();
      const summary = await render();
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
    const move = testCase ? moves[testCase] : undefined;
    viewHost.setCamera(move ? move(0) : sceneView(0, 1000));
    await waitUntilStable();
    if (move) {
      const stepCount = 24;
      for (let step = 1; step <= stepCount; step += 1) {
        viewHost.setCamera(move(step / stepCount));
        await render();
        await new Promise(requestAnimationFrame);
      }
      await waitUntilStable();
    }
    return {
      covered: coverage,
      frames: renderedFrames,
      fullDetail,
      holes,
    };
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

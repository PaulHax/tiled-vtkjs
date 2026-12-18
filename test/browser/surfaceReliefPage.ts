import { createTestSurface, countBackground } from "./surfaceFixturePage";
import {
  createSceneFrame,
  geodeticFromDegrees,
  lookAt,
} from "../../src/webgpu";
import { geodeticToScene, sceneToGeodetic } from "../../src/core/sceneFrame";
import {
  mercatorX,
  mercatorY,
  RAMP_BASE,
  RAMP_ORIGIN,
  rampHeight,
} from "./reliefRamp";

const viewRect = [192, 128] as const;
const frameState = createSceneFrame(
  geodeticFromDegrees(RAMP_ORIGIN.longitude, RAMP_ORIGIN.latitude, RAMP_BASE),
);
const testCase = new URLSearchParams(location.search).get("scenario");

const sceneView = (east: number, height: number) =>
  lookAt([east, -height, height], [east, 0, 0], [0, 0, 1], {
    viewportCssPx: viewRect,
    verticalFov: Math.PI / 3,
  });

const moves: Record<string, (step: number) => ReturnType<typeof sceneView>> = {
  "zoom-in": (step) => sceneView(0, 3000 * 0.1 ** step),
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

const BOUNDARY_LONGITUDE = 5.625;
const onRamp = (lon: number, above = 0) =>
  geodeticToScene(
    frameState,
    geodeticFromDegrees(
      lon,
      RAMP_ORIGIN.latitude,
      rampHeight(mercatorX(lon), mercatorY(RAMP_ORIGIN.latitude)) + above,
    ),
  );
const metersPerDegree =
  111_320 * Math.cos((RAMP_ORIGIN.latitude * Math.PI) / 180);
const blockedNeighbor = () =>
  lookAt(
    onRamp(BOUNDARY_LONGITUDE + 300 / metersPerDegree, 20),
    onRamp(BOUNDARY_LONGITUDE - 8000 / metersPerDegree),
    geodeticToScene(
      frameState,
      geodeticFromDegrees(BOUNDARY_LONGITUDE, RAMP_ORIGIN.latitude, 1e6),
    ).map((sample, index) => sample - onRamp(BOUNDARY_LONGITUDE)[index]!) as [
      number,
      number,
      number,
    ],
    { viewportCssPx: viewRect, verticalFov: Math.PI / 3 },
  );
const borderView = (scale: number) =>
  lookAt(
    [-5200, 5850 - 2950 * scale, 200 + 3000 * scale],
    [-5200, 5850, 200],
    [0, 0, 1],
    { viewportCssPx: viewRect, verticalFov: Math.PI / 3 },
  );
const blocked =
  testCase === "held-neighbour" || testCase?.startsWith("plateau-held") ? 1 : 0;

const runFixture = async () => {
  const {
    host: viewHost,
    member,
    scheduleCount,
    layer,
  } = createTestSurface(frameState, {
    relief: true,
    fallbackHeight:
      testCase === "plateau-plane" || testCase === "plateau-held"
        ? 0
        : undefined,
  });

  let centre = 0;
  let coverage = false;
  let interiors = 0;
  let walls = 0;
  let visible = 0;
  let terrainBackground = 0;
  const render = async () => {
    await viewHost.ready();
    const summary = viewHost.render({
      timestamp: performance.now(),
      intervalMs: null,
    });
    const { data: testData } = await viewHost.readColorPixels();
    if (testCase === "plateau-held-border") {
      walls = 0;
      visible = 0;
      for (let x = 32; x < 160; x++) {
        if (testData[(64 * 192 + x) * 4 + 2] === 140) visible++;
        let run = 0;
        for (let y = 1; y < 128; y++) {
          const i = (y * 192 + x) * 4;
          run =
            testData[i + 2] === 140 &&
            Math.abs(testData[i]! - testData[i - 192 * 4]!) <= 1
              ? run + 1
              : 0;
          if (run >= 8) {
            walls++;
            break;
          }
        }
      }
    }
    centre = testData[4 * (64 * 192 + 96)]!;
    const background = countBackground(testData);
    terrainBackground = countBackground(
      testData,
      (viewRect[1] / 2 + 2) * 4 * viewRect[0],
    );
    if (!background) coverage = true;
    if (coverage) interiors += background;
    return summary;
  };
  const waitUntilStable = async () => {
    for (;;) {
      const before = scheduleCount();
      const summary = await render();
      if (
        summary?.uploadsPending === false &&
        member.workInputs().work.operations <= blocked &&
        before === scheduleCount()
      )
        return;
      await new Promise(requestAnimationFrame);
    }
  };
  const sampleGrid = () => {
    const hits = [];
    for (let currentRow = 0; currentRow < 6; currentRow += 1)
      for (let col = 0; col < 8; col += 1) {
        const pixelX = ((col + 0.5) / 8) * viewRect[0];
        const pixelY = ((currentRow + 0.5) / 6) * viewRect[1];
        const intersection = layer.pick(pixelX, pixelY);
        const position =
          intersection && sceneToGeodetic(frameState, intersection.scenePoint);
        hits.push(
          intersection && position
            ? {
                x: pixelX,
                y: pixelY,
                tileZoom: intersection.tile.z,
                patchZoom: intersection.patch.tile.z,
                longitude: (position.longitude * 180) / Math.PI,
                latitude: (position.latitude * 180) / Math.PI,
                height: position.height,
              }
            : { x: pixelX, y: pixelY },
        );
      }
    return hits;
  };
  try {
    const move = testCase ? moves[testCase] : undefined;
    viewHost.setCamera(
      testCase === "plateau-held-border"
        ? borderView(1)
        : testCase?.startsWith("plateau")
          ? sceneView(-5200, 3800)
          : blocked
            ? blockedNeighbor()
            : move
              ? move(0)
              : sceneView(0, 1000),
    );
    await waitUntilStable();
    if (testCase === "plateau-held-border") {
      let peak = walls;
      let minimum = visible;
      for (const scale of [1.4, 0.9]) {
        viewHost.setCamera(borderView(scale));
        await waitUntilStable();
        peak = Math.max(peak, walls);
        minimum = Math.min(minimum, visible);
      }
      walls = peak;
      visible = minimum;
    }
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
      visible,
      walls,
      covered: coverage,
      holes: interiors,
      groundBackground: terrainBackground,
      centre,
      picks: sampleGrid(),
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

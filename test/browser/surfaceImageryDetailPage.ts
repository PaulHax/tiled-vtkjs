import { createTestSurface } from "./surfaceFixturePage";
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
const query = new URLSearchParams(location.search);
const tilt = (Number(query.get("tilt")) * Math.PI) / 180;
const relief = query.get("ground") === "relief";
const above = 2000;
/** Sample spacing in CSS pixels. */
const interval = 8;
const imageryMaxZoom = Number(query.get("maxZoom"));
const referenceHeight = relief ? RAMP_BASE : 0;
const frameState = createSceneFrame(
  geodeticFromDegrees(
    RAMP_ORIGIN.longitude,
    RAMP_ORIGIN.latitude,
    referenceHeight,
  ),
);

const groundHeight = (lon: number, lat: number) =>
  relief
    ? rampHeight(
        mercatorX((lon * 180) / Math.PI),
        mercatorY((lat * 180) / Math.PI),
      )
    : 0;

const viewCamera = lookAt(
  [0, -above * Math.tan(tilt), above],
  [0, 0, 0],
  [0, 1, 0],
  { viewportCssPx: viewRect, verticalFov: Math.PI / 3 },
);

type Triple = readonly [number, number, number];
const add = (first: Triple, second: Triple, s: number): Triple => [
  first[0] + second[0] * s,
  first[1] + second[1] * s,
  first[2] + second[2] * s,
];
const cross = (first: Triple, second: Triple): Triple => [
  first[1] * second[2] - first[2] * second[1],
  first[2] * second[0] - first[0] * second[2],
  first[0] * second[1] - first[1] * second[0],
];
const unit = (first: Triple): Triple => {
  const spanLength = Math.hypot(...first);
  return [first[0] / spanLength, first[1] / spanLength, first[2] / spanLength];
};

const cameraPosition = viewCamera.eye as Triple;
const forward = viewCamera.forward as Triple;
const up = viewCamera.up as Triple;
const right = cross(forward, up);
const eyeGeodetic = sceneToGeodetic(frameState, cameraPosition);
const below = geodeticToScene(frameState, {
  ...eyeGeodetic,
  height: eyeGeodetic.height - 1,
});
const down = unit([
  below[0] - cameraPosition[0],
  below[1] - cameraPosition[1],
  below[2] - cameraPosition[2],
]);
const { fx, fy, cx, cy } = viewCamera.projection;

const clearance = (ray: Triple, t: number) => {
  const position = sceneToGeodetic(frameState, add(cameraPosition, ray, t));
  return position.height - groundHeight(position.longitude, position.latitude);
};

const groundAt = (pixelX: number, pixelY: number) => {
  const pickRay = unit(
    add(
      add(forward, right, (pixelX + 0.5 - cx) / fx),
      up,
      -(pixelY + 0.5 - cy) / fy,
    ),
  );
  let near = 0;
  let far = 200_000;
  if (clearance(pickRay, far) > 0) return undefined;
  while (far - near > 0.01) {
    const mid = (near + far) / 2;
    if (clearance(pickRay, mid) > 0) near = mid;
    else far = mid;
  }
  const position = sceneToGeodetic(
    frameState,
    add(cameraPosition, pickRay, near),
  );
  return {
    distance: near,
    latitude: position.latitude,
    cosine: pickRay[0] * down[0] + pickRay[1] * down[1] + pickRay[2] * down[2],
  };
};

const runFixture = async () => {
  const {
    host: viewHost,
    member,
    scheduleCount,
  } = createTestSurface(frameState, {
    relief,
    capacity: 512,
    maxZoom: imageryMaxZoom,
  });

  try {
    viewHost.setCamera(viewCamera);
    for (;;) {
      const before = scheduleCount();
      await viewHost.ready();
      const summary = viewHost.render({
        timestamp: performance.now(),
        intervalMs: null,
      });
      const { data: testData, width } = await viewHost.readColorPixels();
      if (
        summary?.uploadsPending === false &&
        !member.workInputs().work.operations &&
        before === scheduleCount()
      ) {
        const vertices = [];
        for (let y = interval / 2; y < viewRect[1]; y += interval)
          for (let x = interval / 2; x < viewRect[0]; x += interval) {
            const terrain = groundAt(x, y);
            if (!terrain) continue;
            const cursor = 4 * (y * width + x);
            vertices.push({
              x,
              y,
              rgb: [...testData.subarray(cursor, cursor + 3)],
              ...terrain,
            });
          }
        return { focal: Math.max(fx, fy), points: vertices };
      }
      await new Promise(requestAnimationFrame);
    }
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

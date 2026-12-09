import { decodeAssets } from "tiled-vtkjs/assets";
import {
  inspectTileset,
  TilesetUnsupportedError,
  TilesetValidationError,
} from "tiled-vtkjs/tiles3d";
import {
  createStreamingScene,
  copcPointCloud,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt, projectToCssPx } from "tiled-vtkjs/webgpu";

const viewport = [160, 100];
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const view = ([x, distance]) =>
  lookAt([x, 0, distance], [x, 0, 0], [0, 1, 0], {
    viewportCssPx: viewport,
    verticalFov: 2 * Math.atan(0.5),
  });

let scene;
let tiles;
let errors;
let allowContentFailure;
let failures;
let drawnHistory;
let previousIds;

async function open({
  path,
  camera = [0, 4],
  placement = identity,
  errorPx = 16,
  copc,
  calibrated,
  pickMetadata,
  keepRenderingAfterContentError = false,
}) {
  allowContentFailure = keepRenderingAfterContentError;
  errors = [];
  failures = Promise.withResolvers();
  drawnHistory = [];
  previousIds = "";
  const onError = (value) => {
    errors.push(value);
    failures.resolve(value);
  };
  const worker = new URL("/tiles3d-decode.js", location.href).href;
  scene = await createStreamingScene({
    container: document.querySelector("main"),
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: calibrated
      ? lookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], {
          viewportCssPx: viewport,
          calibration: {
            viewportCssPx: [20, 10, 120, 80],
            imageSizePx: [120, 80],
            fx: 80,
            fy: 80,
            cx: 60,
            cy: 40,
            ndcWarp: [1, 0, 0.5, 0, 1, 0.2, 0.12, 0, 1],
          },
        })
      : view(camera),
    assets: decodeAssets({
      base: location.origin + "/",
      tilesetWorker: worker,
    }),
    background: [0, 0, 0],
    onError,
  });
  tiles = await scene.add(
    tileset3d({
      url: new URL(path, location.href).href,
      tilesetToScene: placement,
      maximumScreenSpaceErrorPx: errorPx,
      pickMetadata,
      onError,
    }),
  ).ready;
  if (copc) {
    const origin = calibrated ? [-1, 0, 0] : [0, 0.8, 0];
    const points = await scene.add(
      copcPointCloud({
        ...(calibrated
          ? { presentation: { mode: "fixed", diameterCssPx: 7 } }
          : {}),
        source: {
          metadata: { pointCount: 1 },
          async nodes(key) {
            return [
              {
                key,
                pointCount: 1,
                bounds: calibrated
                  ? { min: [-1.1, -0.1, -0.1], max: [-0.9, 0.1, 0.1] }
                  : { min: [-0.1, 0.7, -0.1], max: [0.1, 0.9, 0.1] },
                spacing: 0.01,
                children: [],
              },
            ];
          },
          async loadTile() {
            return {
              positions: new Float32Array([0, 0, 0]),
              rgb: new Uint8Array(calibrated ? [0, 255, 0] : [0, 255, 255]),
              origin,
              pointCount: 1,
            };
          },
        },
      }),
    ).ready;
    if (calibrated) {
      const main = document.querySelector("main");
      const canvas = main.querySelector("canvas");
      const size = document.createElement("output");
      size.dataset.calibratedFrame = "";
      const hit = document.createElement("output");
      hit.dataset.calibratedPick = "";
      const resize = document.createElement("button");
      resize.textContent = "Resize calibrated view";
      resize.onclick = () => {
        main.style.width = "192px";
        main.style.height = "120px";
      };
      document.body.append(resize, size, hit);

      let presented;
      scene.onFrame((view) => {
        presented = view;
        size.value = view.viewportCssPx.join(" x ");
      });
      main.addEventListener("click", (event) => {
        if (!presented) return;
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const point = points.pick(presented, x, y);
        const splat = tiles.pick(presented, x, y);
        hit.value = JSON.stringify({
          point: point?.status === "hit" ? point : undefined,
          splat: splat?.status === "hit" ? splat : undefined,
        });
      });
      scene.invalidate();
    }
  }
  scene.onFrame(() => {
    const ids = [...tiles.stats().renderer.drawnTileIds].sort();
    const key = ids.join();
    if (key === previousIds) return;
    previousIds = key;
    drawnHistory.push(ids);
  });
}

function settled(held, expectedPoints, markerColors) {
  if (!allowContentFailure && errors.length) return Promise.reject(errors[0]);
  return new Promise((resolve, reject) => {
    const finish = scene.onFrame((camera, report) => {
      const state = tiles.stats();
      if (
        state.sourceState !== "ready" ||
        state.pending > held ||
        (expectedPoints === undefined
          ? state.renderer.drawnTiles !== state.selectedTiles
          : state.renderer.drawnPoints !== expectedPoints) ||
        scene.stats().requests.pending > held ||
        report.uploadsPending ||
        report.uploadJobs !== 0
      ) {
        return;
      }
      if (markerColors) {
        const samples = markerColors.map(([point, color]) => ({
          pixel: projectToCssPx(camera, point),
          color,
        }));
        finish();
        void scene.host.readColorPixels().then((image) => {
          const painted = samples.every(({ pixel, color }) => {
            if (!pixel) return false;
            const index =
              (Math.floor(pixel[1]) * image.width + Math.floor(pixel[0])) * 4;
            return color.every(
              (value, channel) => image.data[index + channel] === value,
            );
          });
          if (painted) resolve({ camera, image });
          else
            void settled(held, expectedPoints, markerColors).then(
              resolve,
              reject,
            );
        }, reject);
        return;
      }
      finish();
      resolve({ camera });
    });
    if (!allowContentFailure)
      void failures.promise.then((failure) => {
        finish();
        reject(failure);
      });
    scene.invalidate();
  });
}

const move = (camera) => scene.navigation.setCamera(view(camera));

async function snapshot(markers, held = 0, expectedPoints, markerColors) {
  const frame = await settled(held, expectedPoints, markerColors);
  const { camera } = frame;
  const image = frame.image ?? (await scene.host.readColorPixels());
  const samples = Object.fromEntries(
    Object.entries(markers).map(([name, point]) => {
      const pixel = projectToCssPx(camera, point);
      if (!pixel) throw new Error("Marker is behind the camera: " + name);
      const [x, y] = pixel;
      const pick = tiles.pick(camera, x, y);
      if (x < 0 || x >= image.width || y < 0 || y >= image.height)
        throw new Error("Marker is off the canvas: " + name);
      const offset = (Math.floor(y) * image.width + Math.floor(x)) * 4;
      return [
        name,
        { pick, rgb: [...image.data.subarray(offset, offset + 3)] },
      ];
    }),
  );
  return {
    samples,
    history: drawnHistory.splice(0),
    credits: scene.attributions(),
    drawn: [...tiles.stats().renderer.drawnTileIds].sort(),
    cacheBytes: scene.stats().cacheBytes,
    memoryLimited: tiles.stats().memoryLimited,
    drawnPoints: tiles.stats().renderer.drawnPoints,
    errorCount: errors.length,
  };
}

function setCacheBytes(cacheBytes) {
  const budgets = scene.host.budgets();
  if (!budgets) throw new Error("Scene has no device budgets");
  scene.setBudgets({ ...budgets, cacheBytes });
}

const setPointBudget = (points) => {
  const budgets = scene.host.budgets();
  scene.setBudgets({ ...budgets, budgets: { ...budgets.budgets, points } });
};

const failure = async () => {
  throw await failures.promise;
};

const reportedFailure = async () => {
  const value = await failures.promise;
  return {
    typed:
      value instanceof TilesetUnsupportedError ||
      value instanceof TilesetValidationError,
    name: value.name,
    feature: value.feature,
    path: value.path,
    ...(value instanceof TilesetValidationError
      ? { reason: value.reason }
      : {}),
  };
};

const legacyFailure = async () => {
  const value = await failures.promise;
  const image = await scene.host.readColorPixels();
  const pixel =
    (Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)) *
    4;
  return {
    typed:
      value instanceof TilesetUnsupportedError ||
      value instanceof TilesetValidationError,
    name: value.name,
    path: value.path,
    reason: value.reason ?? value.feature ?? value.message,
    center: [...image.data.subarray(pixel, pixel + 3)],
  };
};

window.tilesetJsonFixture = {
  open,
  move,
  snapshot,
  setCacheBytes,
  setPointBudget,
  failure,
  reportedFailure,
  legacyFailure,
  inspect: (path) =>
    inspectTileset({
      url: new URL(path, location.href),
      workerUrl: new URL("/tiles3d-decode.js", location.href),
    }),
};

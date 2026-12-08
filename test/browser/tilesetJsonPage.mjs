import { decodeAssets } from "tiled-vtkjs/assets";
import {
  inspectTileset,
  TilesetUnsupportedError,
  TilesetValidationError,
} from "tiled-vtkjs/tiles3d";
import {
  createStreamingScene,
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
let error;
let failures;
let drawnHistory;
let previousIds;

async function open({
  path,
  camera = [0, 4],
  placement = identity,
  errorPx = 16,
}) {
  failures = Promise.withResolvers();
  drawnHistory = [];
  previousIds = "";
  const onError = (value) => {
    error = value;
    failures.resolve(value);
  };
  const worker = new URL("/tiles3d-decode.js", location.href).href;
  scene = await createStreamingScene({
    container: document.querySelector("main"),
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: view(camera),
    assets: decodeAssets({ tilesetWorker: worker }),
    background: [0, 0, 0],
    onError,
  });
  tiles = await scene.add(
    tileset3d({
      url: new URL(path, location.href).href,
      tilesetToScene: placement,
      maximumScreenSpaceErrorPx: errorPx,
      onError,
    }),
  ).ready;
  scene.onFrame(() => {
    const ids = [...tiles.stats().renderer.drawnTileIds].sort();
    const key = ids.join();
    if (key === previousIds) return;
    previousIds = key;
    drawnHistory.push(ids);
  });
}

function settled(held) {
  if (error) return Promise.reject(error);
  return new Promise((resolve, reject) => {
    const finish = scene.onFrame((camera, report) => {
      const state = tiles.stats();
      if (
        state.sourceState !== "ready" ||
        state.pending > held ||
        state.renderer.drawnTiles !== state.selectedTiles ||
        scene.stats().requests.pending > held ||
        report.uploadsPending ||
        report.uploadJobs !== 0
      ) {
        return;
      }
      finish();
      resolve(camera);
    });
    void failures.promise.then((failure) => {
      finish();
      reject(failure);
    });
    scene.invalidate();
  });
}

const move = (camera) => scene.navigation.setCamera(view(camera));

async function snapshot(markers, held = 0) {
  const camera = await settled(held);
  const image = await scene.host.readColorPixels();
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
    drawn: [...tiles.stats().renderer.drawnTileIds].sort(),
    cacheBytes: scene.stats().cacheBytes,
    memoryLimited: tiles.stats().memoryLimited,
  };
}

function setCacheBytes(cacheBytes) {
  const budgets = scene.host.budgets();
  if (!budgets) throw new Error("Scene has no device budgets");
  scene.setBudgets({ ...budgets, cacheBytes });
}

const failure = async () => {
  throw await failures.promise;
};

const reportedFailure = async () => {
  const value = await failures.promise;
  return {
    typed: value instanceof TilesetUnsupportedError,
    name: value.name,
    feature: value.feature,
    path: value.path,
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
  failure,
  reportedFailure,
  legacyFailure,
  inspect: (path) =>
    inspectTileset({
      url: new URL(path, location.href),
      workerUrl: new URL("/tiles3d-decode.js", location.href),
    }),
};

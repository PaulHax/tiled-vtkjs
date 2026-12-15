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
  type StreamingScene,
} from "tiled-vtkjs/scene";
import {
  lookAt,
  projectToCssPx,
  type SceneCamera,
  type Vec3,
} from "tiled-vtkjs/webgpu";

import type { TilesetMember } from "./pageTypes";

type CameraPose = readonly [x: number, distance: number];
type MarkerRgb = readonly [point: Vec3, rgb: readonly number[]];
type PixelData = Awaited<ReturnType<StreamingScene["host"]["readColorPixels"]>>;
type Settled = { camera: SceneCamera; image?: PixelData };

const viewRect = [160, 100] as const;
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const sceneView = ([tileX, separation]: CameraPose) =>
  lookAt([tileX, 0, separation], [tileX, 0, 0], [0, 1, 0], {
    viewportCssPx: viewRect,
    verticalFov: 2 * Math.atan(0.5),
  });

let viewer: StreamingScene;
let tileSet: TilesetMember;
let reportedErrors: unknown[];
let permitFailedContent: boolean;
let issues: PromiseWithResolvers<unknown>;
let drawLog: string[][];
let priorIds: string;

async function open({
  path,
  camera = [0, 4],
  placement = identity,
  errorPx = 16,
  copc,
  calibrated,
  pickMetadata,
  keepRenderingAfterContentError = false,
}: {
  path: string;
  camera?: CameraPose;
  placement?: readonly number[];
  errorPx?: number;
  copc?: boolean;
  calibrated?: boolean;
  pickMetadata?: boolean;
  keepRenderingAfterContentError?: boolean;
}) {
  permitFailedContent = keepRenderingAfterContentError;
  reportedErrors = [];
  issues = Promise.withResolvers<unknown>();
  drawLog = [];
  priorIds = "";
  const onError = (sample: unknown) => {
    reportedErrors.push(sample);
    issues.resolve(sample);
  };
  const worker = new URL("/tiles3d-decode.js", location.href).href;
  viewer = createStreamingScene({
    container: document.querySelector("main")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: calibrated
      ? lookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], {
          viewportCssPx: viewRect,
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
      : sceneView(camera),
    assets: decodeAssets({
      base: location.origin + "/",
      tilesetWorker: worker,
    }),
    background: [0, 0, 0],
    onError,
  });
  tileSet = await viewer.add(
    tileset3d({
      url: new URL(path, location.href).href,
      tilesetToScene: placement,
      maximumScreenSpaceErrorPx: errorPx,
      pickMetadata,
      onError,
    }),
  ).ready;
  if (copc) {
    const baseOrigin: Vec3 = calibrated ? [-1, 0, 0] : [0, 0.8, 0];
    const points = await viewer.add(
      copcPointCloud({
        ...(calibrated
          ? { presentation: { mode: "fixed", diameterCssPx: 7 } }
          : {}),
        source: {
          metadata: () => ({ pointCount: 1 }),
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
              origin: baseOrigin,
              pointCount: 1,
            };
          },
        },
      }),
    ).ready;
    if (calibrated) {
      const main = document.querySelector("main")!;
      const renderCanvas = main.querySelector("canvas")!;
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

      let onScreen: SceneCamera | undefined;
      viewer.onFrame((view) => {
        onScreen = view;
        size.value = view.viewportCssPx.join(" x ");
      });
      main.addEventListener("click", (event) => {
        if (!onScreen) return;
        const rect = renderCanvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const point = points.pick(onScreen, x, y);
        const splat = tileSet.pick(onScreen, x, y);
        hit.value = JSON.stringify({
          point: point?.status === "hit" ? point : undefined,
          splat: splat?.status === "hit" ? splat : undefined,
        });
      });
      viewer.invalidate();
    }
  }
  viewer.onFrame(() => {
    const ids = [...tileSet.stats().renderer.drawnTileIds].sort();
    const key = ids.join();
    if (key === priorIds) return;
    priorIds = key;
    drawLog.push(ids);
  });
}

function stableFrame(
  blocked: number,
  expectedPoints?: number,
  markerColors?: readonly MarkerRgb[],
): Promise<Settled> {
  if (!permitFailedContent && reportedErrors.length)
    return Promise.reject(reportedErrors[0]);
  return new Promise<Settled>((fulfill, fail) => {
    const finish = viewer.onFrame((camera, report) => {
      const state = tileSet.stats();
      if (
        state.sourceState !== "ready" ||
        state.pending > blocked ||
        (expectedPoints === undefined
          ? state.renderer.drawnTiles !== state.selectedTiles
          : state.renderer.drawnPoints !== expectedPoints) ||
        viewer.stats().requests.pending > blocked ||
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
        void viewer.host.readColorPixels().then((image) => {
          const painted = samples.every(({ pixel, color }) => {
            if (!pixel) return false;
            const index =
              (Math.floor(pixel[1]) * image.width + Math.floor(pixel[0])) * 4;
            return color.every(
              (value, channel) => image.data[index + channel] === value,
            );
          });
          if (painted) fulfill({ camera, image });
          else
            void stableFrame(blocked, expectedPoints, markerColors).then(
              fulfill,
              fail,
            );
        }, fail);
        return;
      }
      finish();
      fulfill({ camera });
    });
    if (!permitFailedContent)
      void issues.promise.then((failure) => {
        finish();
        fail(failure);
      });
    viewer.invalidate();
  });
}

const move = (viewCamera: CameraPose) =>
  viewer.navigation.setCamera(sceneView(viewCamera));

async function captureState(
  markers: Readonly<Record<string, Vec3>>,
  blocked = 0,
  expectedPoints?: number,
  markerColors?: readonly MarkerRgb[],
) {
  const frame = await stableFrame(blocked, expectedPoints, markerColors);
  const { camera } = frame;
  const image = frame.image ?? (await viewer.host.readColorPixels());
  const samples = Object.fromEntries(
    Object.entries(markers).map(([name, point]) => {
      const pixel = projectToCssPx(camera, point);
      if (!pixel) throw new Error("Marker is behind the camera: " + name);
      const [x, y] = pixel;
      const pick = tileSet.pick(camera, x, y);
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
    history: drawLog.splice(0),
    credits: viewer.attributions(),
    drawn: [...tileSet.stats().renderer.drawnTileIds].sort(),
    cacheBytes: viewer.stats().cacheBytes,
    memoryLimited: tileSet.stats().memoryLimited,
    drawnPoints: tileSet.stats().renderer.drawnPoints,
    errorCount: reportedErrors.length,
  };
}

function resizeCache(cacheBytes: number) {
  const budgets = viewer.host.budgets();
  if (!budgets) throw new Error("Cannot read GPU budgets");
  viewer.setBudgets({ ...budgets, cacheBytes });
}

const setPointBudget = (vertices: number) => {
  const budgets = viewer.host.budgets();
  if (!budgets) throw new Error("Cannot read GPU budgets");
  viewer.setBudgets({
    ...budgets,
    budgets: { ...budgets.budgets, points: vertices },
  });
};

const failure = async () => {
  throw await issues.promise;
};

const readFailureFields = (sample: unknown) => {
  const fieldKey = (keyName: string): unknown =>
    typeof sample === "object" && sample !== null
      ? Reflect.get(sample, keyName)
      : undefined;
  return {
    name: fieldKey("name"),
    message: fieldKey("message"),
    feature: fieldKey("feature"),
    path: fieldKey("path"),
    reason: fieldKey("reason"),
  };
};

const reportedFailure = async () => {
  const value = await issues.promise;
  const { name, feature, path } = readFailureFields(value);
  return {
    typed:
      value instanceof TilesetUnsupportedError ||
      value instanceof TilesetValidationError,
    name,
    feature,
    path,
    ...(value instanceof TilesetValidationError
      ? { reason: value.reason }
      : {}),
  };
};

const legacyFailure = async () => {
  const value = await issues.promise;
  const image = await viewer.host.readColorPixels();
  const pixel =
    (Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)) *
    4;
  const { name, path, reason, feature, message } = readFailureFields(value);
  return {
    typed:
      value instanceof TilesetUnsupportedError ||
      value instanceof TilesetValidationError,
    name,
    path,
    reason: reason ?? feature ?? message,
    center: [...image.data.subarray(pixel, pixel + 3)],
  };
};

const makeTilesetJson = {
  open,
  move,
  snapshot: captureState,
  setCacheBytes: resizeCache,
  setPointBudget,
  failure,
  reportedFailure,
  legacyFailure,
  inspect: (filePath: string) =>
    inspectTileset({
      url: new URL(filePath, location.href),
      workerUrl: new URL("/tiles3d-decode.js", location.href),
    }),
};
Object.assign(window, { tilesetJsonFixture: makeTilesetJson });

import * as inspection from "tiled-vtkjs/tiles3d";
import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt } from "tiled-vtkjs/webgpu";

const workerUrl = new URL("/tiles3d-decode.js", location.href);
const originalFetch = window.fetch.bind(window);
window.fetch = (input, options) => {
  const url = new URL(
    input instanceof Request ? input.url : input,
    location.href,
  );
  if (url.pathname.startsWith("/inspect/"))
    throw new Error("Inspection fetched from the main window");
  return originalFetch(input, options);
};

function publicError(error) {
  return {
    name: error.name,
    message: error.message,
    path: error.path,
    reason: error.reason,
    feature: error.feature,
    extension: error.extension,
    validation: error instanceof inspection.TilesetValidationError,
    unsupportedExtension:
      error instanceof inspection.TileUnsupportedExtensionError,
  };
}

async function inspect(path) {
  try {
    return {
      report: await inspection.inspectTileset({
        url: new URL(path, location.href),
        workerUrl,
      }),
    };
  } catch (error) {
    return { error: publicError(error) };
  }
}

async function render(path) {
  const camera = lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: 2 * Math.atan(0.5),
  });
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const scene = await createStreamingScene({
    container: document.querySelector("main"),
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: camera,
    assets: decodeAssets({ tilesetWorker: workerUrl.href }),
    background: [0, 0, 0],
  });
  let unsubscribe;
  try {
    const outcome = Promise.withResolvers();
    const member = await scene.add(
      tileset3d({
        url: new URL(path, location.href).href,
        tilesetToScene: identity,
        onError: (error) => outcome.resolve({ error: publicError(error) }),
      }),
    ).ready;
    const testPick = () => {
      const pick = member.pick(camera, 64, 64);
      if (pick?.status === "hit") {
        outcome.resolve({
          pick: pick.status,
          ignored: member.stats().ignoredExtensions,
          sceneIgnored: scene.stats().ignoredExtensions,
        });
      }
    };
    unsubscribe = scene.onFrame(testPick);
    testPick();
    const result = await outcome.promise;
    if (result.error) return result;
    const pixels = await scene.host.readColorPixels();
    const offset = (64 * pixels.width + 64) * 4;
    return { ...result, rgb: [...pixels.data.subarray(offset, offset + 3)] };
  } finally {
    unsubscribe?.();
    scene.dispose();
  }
}

Object.assign(window, { tilesetInspectionFixture: { inspect, render } });

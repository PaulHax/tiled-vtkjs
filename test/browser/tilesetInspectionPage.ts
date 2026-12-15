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
window.fetch = (sourceData: RequestInfo | URL, config?: RequestInit) => {
  const url = new URL(
    sourceData instanceof Request ? sourceData.url : sourceData,
    location.href,
  );
  if (url.pathname.startsWith("/inspect/"))
    throw new Error("Inspection fetched from the main window");
  return originalFetch(sourceData, config);
};

function publicError(cause: unknown) {
  if (!(cause instanceof Error)) return { message: String(cause) };
  return {
    name: cause.name,
    message: cause.message,
    path: "path" in cause ? cause.path : undefined,
    reason: "reason" in cause ? cause.reason : undefined,
    feature: "feature" in cause ? cause.feature : undefined,
    extension: "extension" in cause ? cause.extension : undefined,
    validation: cause instanceof inspection.TilesetValidationError,
    unsupportedExtension:
      cause instanceof inspection.TileUnsupportedExtensionError,
  };
}

async function inspect(filePath: string) {
  try {
    return {
      report: await inspection.inspectTileset({
        url: new URL(filePath, location.href),
        workerUrl,
      }),
    };
  } catch (error) {
    return { error: publicError(error) };
  }
}

async function render(filePath: string) {
  const camera = lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: 2 * Math.atan(0.5),
  });
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const viewer = createStreamingScene({
    container: document.querySelector("main")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: camera,
    assets: decodeAssets({ tilesetWorker: workerUrl.href }),
    background: [0, 0, 0],
  });
  let stopListening: (() => void) | undefined;
  type Outcome =
    | { error: ReturnType<typeof publicError> }
    | { pick: "hit"; ignored: unknown; sceneIgnored: unknown };
  try {
    const statusResult = Promise.withResolvers<Outcome>();
    const member = await viewer.add(
      tileset3d({
        url: new URL(filePath, location.href).href,
        tilesetToScene: identity,
        onError: (error) => statusResult.resolve({ error: publicError(error) }),
      }),
    ).ready;
    const testPick = () => {
      const pick = member.pick(camera, 64, 64);
      if (pick?.status === "hit") {
        statusResult.resolve({
          pick: pick.status,
          ignored: member.stats().ignoredExtensions,
          sceneIgnored: viewer.stats().ignoredExtensions,
        });
      }
    };
    stopListening = viewer.onFrame(testPick);
    testPick();
    const result = await statusResult.promise;
    if ("error" in result) return result;
    const pixels = await viewer.host.readColorPixels();
    const offset = (64 * pixels.width + 64) * 4;
    return { ...result, rgb: [...pixels.data.subarray(offset, offset + 3)] };
  } finally {
    stopListening?.();
    viewer.dispose();
  }
}

Object.assign(window, { tilesetInspectionFixture: { inspect, render } });

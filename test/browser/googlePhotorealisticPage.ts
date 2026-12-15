import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createGooglePhotorealisticSession,
  createStreamingScene,
  googlePhotorealisticTiles,
  sceneFrameAt,
  tileset3d,
  type StreamingScene,
  type StreamingSceneMember,
} from "tiled-vtkjs/scene";
import {
  lookAt,
  projectToCssPx,
  type SceneCamera,
  type Vec3,
} from "tiled-vtkjs/webgpu";

import type { MemberOf, TilesetMember } from "./pageTypes";

type GoogleLayer = MemberOf<ReturnType<typeof googlePhotorealisticTiles>>;
type ReportedError = ReturnType<typeof publicError>;
type View = {
  viewport: HTMLElement;
  scene: StreamingScene;
  camera: SceneCamera;
  errors: ReportedError[];
  handle?: StreamingSceneMember<GoogleLayer>;
  google?: GoogleLayer;
  local?: TilesetMember;
};

const viewSize = 192;
const indicator: Vec3 = [-13, 0, 0];
const secondMarker: Vec3 = [-13, 35, 0];
const cameraFor = (x: number) =>
  lookAt([x, 0, 87], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [viewSize, viewSize],
    verticalFov: Math.PI / 3,
  });
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const url = (filePath: string) => new URL(filePath, location.href).href;
const assets = decodeAssets({
  base: url("/dist/"),
  wasm: {
    draco: {
      wrapperUrl: url("/draco/draco_wasm_wrapper.js"),
      wasmUrl: url("/draco/draco_decoder.wasm"),
    },
  },
});
const session = createGooglePhotorealisticSession();
const renderViews = new Map<string, View>();
const publicError = (failure: unknown) => {
  if (!(failure instanceof Error)) return { message: String(failure) };
  return {
    name: failure.name,
    message: failure.message,
    status: "status" in failure ? failure.status : undefined,
    cause: failure.cause instanceof Error ? failure.cause.message : undefined,
    stack: failure.stack,
  };
};

async function openView(
  identifier: string,
  {
    apiKey,
    companion = false,
    x: pixelX = 0,
  }: { apiKey: string; companion?: boolean; x?: number },
) {
  const viewport = document.createElement("section");
  viewport.dataset.view = identifier;
  document.querySelector("main")!.append(viewport);
  const reportedErrors: ReportedError[] = [];
  const recordError = (error: unknown) =>
    reportedErrors.push(publicError(error));
  const viewer = createStreamingScene({
    container: viewport,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: cameraFor(pixelX),
    background: [0, 0, 0],
    assets,
    onError: recordError,
  });
  const entry: View = {
    viewport,
    scene: viewer,
    camera: cameraFor(pixelX),
    errors: reportedErrors,
  };
  renderViews.set(identifier, entry);
  viewer.onFrame((camera) => {
    entry.camera = camera;
  });
  const google = viewer.add(
    googlePhotorealisticTiles({ session, apiKey, tilesetToScene: identity }),
    "google",
  );
  entry.handle = google;
  void google.ready.then(
    (member) => {
      entry.google = member;
    },
    () => {},
  );
  if (companion) {
    const placement = [...identity];
    placement[13] = 35;
    const handle = viewer.add(
      tileset3d({
        url: url("/companion.json"),
        tilesetToScene: placement,
        attribution: { text: "Local survey" },
      }),
      "local",
    );
    void handle.ready.then(
      (member) => {
        entry.local = member;
      },
      () => {},
    );
  }
}

function close(identifier: string) {
  const entry = renderViews.get(identifier);
  if (!entry) return;
  entry.scene.dispose();
  entry.viewport.remove();
  renderViews.delete(identifier);
}

function pickPixel(
  sample: View,
  member: GoogleLayer | TilesetMember | undefined,
  worldPosition: Vec3,
) {
  if (!member) return;
  const position = projectToCssPx(sample.camera, worldPosition);
  if (!position) return;
  return member.pick(sample.camera, ...position);
}

async function palette(identifier: string) {
  const sample = sceneView(identifier);
  const actual = await sample.scene.host.readColorPixels();
  const readValue = (worldPosition: Vec3) => {
    const position = projectToCssPx(sample.camera, worldPosition);
    if (!position)
      throw new Error(`${worldPosition} falls outside the viewport`);
    const pixelX = Math.floor(position[0]);
    const pixelY = Math.floor(position[1]);
    const offset = (pixelY * actual.width + pixelX) * 4;
    return Array.from(actual.data.slice(offset, offset + 3));
  };
  return {
    google: readValue(indicator),
    ...(sample.local ? { local: readValue(secondMarker) } : {}),
  };
}

function sceneView(identifier: string) {
  const sample = renderViews.get(identifier);
  if (!sample) throw new Error(`No view ${identifier}`);
  return sample;
}

const makeGoogleTiles = {
  open: openView,
  close,
  colors: palette,
  inspect(identifier: string) {
    const sample = sceneView(identifier);
    return {
      google: pickPixel(sample, sample.google, indicator)?.status,
      local: pickPixel(sample, sample.local, secondMarker)?.status,
      attributions: sample.scene.attributions(),
      errors: sample.errors,
      eye: sample.camera.eye,
      member: sample.google?.stats(),
      adapter: sample.scene.host.adapterInfo(),
    };
  },
  stats: () => session.stats(),
  setVisible(identifier: string, visible: boolean) {
    sceneView(identifier).handle!.setVisible(visible);
  },
  move(identifier: string, x: number) {
    sceneView(identifier).scene.navigation.setCamera(cameraFor(x));
  },
};
Object.assign(window, { googleTilesFixture: makeGoogleTiles });

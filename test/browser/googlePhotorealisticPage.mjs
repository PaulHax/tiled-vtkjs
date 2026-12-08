import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createGooglePhotorealisticSession,
  createStreamingScene,
  googlePhotorealisticTiles,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt, projectToCssPx } from "tiled-vtkjs/webgpu";

const viewSize = 192;
const marker = [-13, 0, 0];
const companionMarker = [-13, 35, 0];
const cameraAt = (x) =>
  lookAt([x, 0, 87], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [viewSize, viewSize],
    verticalFov: Math.PI / 3,
  });
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const url = (path) => new URL(path, location.href).href;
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
const views = new Map();
const publicError = (error) => ({
  name: error.name,
  message: error.message,
  status: error.status,
  cause: error.cause?.message,
  stack: error.stack,
});

async function open(id, { apiKey, companion = false, x = 0 }) {
  const viewport = document.createElement("section");
  viewport.dataset.view = id;
  document.querySelector("main").append(viewport);
  const errors = [];
  const recordError = (error) => errors.push(publicError(error));
  const scene = await createStreamingScene({
    container: viewport,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: cameraAt(x),
    background: [0, 0, 0],
    assets,
    onError: recordError,
  });
  const entry = { viewport, scene, camera: cameraAt(x), errors };
  views.set(id, entry);
  scene.onFrame((camera) => {
    entry.camera = camera;
  });
  entry.handle = scene.add(
    googlePhotorealisticTiles({ session, apiKey, tilesetToScene: identity }),
    "google",
  );
  void entry.handle.ready.then(
    (member) => {
      entry.google = member;
    },
    () => {},
  );
  if (companion) {
    const placement = [...identity];
    placement[13] = 35;
    const handle = scene.add(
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

function close(id) {
  const entry = views.get(id);
  if (!entry) return;
  entry.scene.dispose();
  entry.viewport.remove();
  views.delete(id);
}

function pickAt(entry, member, world) {
  if (!member) return;
  const position = projectToCssPx(entry.camera, world);
  if (!position) return;
  return member.pick(entry.camera, ...position);
}

async function colors(id) {
  const entry = views.get(id);
  const actual = await entry.scene.host.readColorPixels();
  const read = (world) => {
    const [x, y] = projectToCssPx(entry.camera, world).map(Math.floor);
    const offset = (y * actual.width + x) * 4;
    return Array.from(actual.data.slice(offset, offset + 3));
  };
  return {
    google: read(marker),
    ...(entry.local ? { local: read(companionMarker) } : {}),
  };
}

window.googleTilesFixture = {
  open,
  close,
  colors,
  inspect(id) {
    const entry = views.get(id);
    return {
      google: pickAt(entry, entry.google, marker)?.status,
      local: pickAt(entry, entry.local, companionMarker)?.status,
      attributions: entry.scene.attributions(),
      errors: entry.errors,
      eye: entry.camera.eye,
      member: entry.google?.stats(),
      adapter: entry.scene.host.adapterInfo(),
    };
  },
  stats: () => session.stats(),
  setVisible(id, visible) {
    views.get(id).handle.setVisible(visible);
  },
  move(id, x) {
    views.get(id).scene.navigation.setCamera(cameraAt(x));
  },
};

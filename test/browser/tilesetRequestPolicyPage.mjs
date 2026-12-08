import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt } from "tiled-vtkjs/webgpu";

const camera = lookAt([3, -0.25, 0.25], [0, -0.25, 0.25], [0, 0, 1], {
  viewportCssPx: [128, 128],
  verticalFov: Math.PI / 4,
});
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const publicError = (error) => ({
  name: error.name,
  message: error.message,
  stack: error.stack,
  cause: error.cause?.message,
});
const mount = async ({ jsonOnlyDocument, ...options }) => {
  const result = Promise.withResolvers();
  const errors = [];
  const onError = (error) => {
    const record = publicError(error);
    errors.push(record);
    result.resolve({ error: record });
  };
  const scene = await createStreamingScene({
    container: document.querySelector("main"),
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: camera,
    assets: decodeAssets({
      tilesetWorker: new URL("/worker.js", location.href).href,
    }),
    background: [0, 0, 0],
    onError,
  });
  const handle = scene.add(
    tileset3d({
      ...options,
      ...(jsonOnlyDocument === undefined
        ? {}
        : {
            fetchTileset: async () => ({
              ok: true,
              status: 200,
              json: async () => jsonOnlyDocument,
            }),
          }),
      tilesetToScene: identity,
      onError,
    }),
  );
  const member = await handle.ready.catch(() => undefined);
  if (member) {
    const pick = () => {
      if (member.pick(camera, 64, 64)?.status === "hit") {
        result.resolve({ picked: true });
      }
    };
    scene.onFrame(pick);
    pick();
  }
  window.tilesetPolicyMember = {
    result: result.promise,
    setRequestRules: (rules) => member.setRequestRules(rules),
    diagnostics: () => ({
      errors,
      scene: scene.stats(),
      tileset: member?.stats(),
    }),
    release: () => scene.dispose(),
  };
};
window.tilesetPolicyFixture = { mount };

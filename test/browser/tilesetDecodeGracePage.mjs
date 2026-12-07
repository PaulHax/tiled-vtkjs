import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";
import triangleSource from "../fixtures/tiles3d-decode/unlit-triangle.gltf?raw";

Object.defineProperty(navigator, "hardwareConcurrency", { value: 2 });
const output = document.querySelector("output");
const failures = [];
const phase = (name) => (output.dataset.phase = name);
const scene = await createStreamingScene({
  container: document.querySelector("#view"),
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  background: [0, 0, 0],
  initialCamera: lookAt([0.25, -3, 0.25], [0.25, 0, 0.25], [0, 0, 1], {
    viewportCssPx: [96, 96],
  }),
  assets: decodeAssets({ base: new URL("../dist/", location.href) }),
  onError(error) {
    failures.push(String(error));
    output.value = JSON.stringify({
      error: String(error),
      phase: output.dataset.phase,
    });
    output.dataset.ready = "true";
  },
});
const painted = (act, ready = () => true) =>
  new Promise((resolve, reject) => {
    const off = scene.onFrame(() => {
      if (!failures.length && !ready()) return;
      off();
      if (failures.length) reject(new Error(failures.join("\n")));
      else resolve();
    });
    act();
    scene.invalidate();
  });

const decoderHeld = Promise.withResolvers();
const decoderRelease = Promise.withResolvers();
const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (message, ...options) {
  if (
    message.kind === "decode" &&
    new URL(message.request.contentUrl).pathname.endsWith("/blocker.gltf")
  ) {
    void decoderRelease.promise.then(() =>
      post.call(this, message, ...options),
    );
    decoderHeld.resolve();
  } else {
    post.call(this, message, ...options);
  }
};

const bodyRead = Promise.withResolvers();
const bodyRelease = Promise.withResolvers();
let deliveries = 0;
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const add = (name, color, x) => {
  const gltf = JSON.parse(triangleSource);
  gltf.materials[0].doubleSided = true;
  gltf.materials[0].pbrMetallicRoughness = { baseColorFactor: [...color, 1] };
  const content = JSON.stringify(gltf);
  return scene.add(
    tileset3d({
      url: new URL(name + ".json", location.href).href,
      tilesetToScene: identity,
      fetchTileset: async () =>
        Response.json({
          asset: { version: "1.1" },
          geometricError: 0,
          root: {
            refine: "REPLACE",
            boundingVolume: { box: [0, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0, 2] },
            transform: [...identity.slice(0, 12), x, 0, 0, 1],
            geometricError: 0,
            content: { uri: name + ".gltf" },
          },
        }),
      fetchContent: async () => {
        const response = new Response(content);
        if (name === "subject" && ++deliveries === 1) {
          const read = response.arrayBuffer.bind(response);
          response.arrayBuffer = async () => {
            bodyRead.resolve();
            await bodyRelease.promise;
            return read();
          };
        }
        return response;
      },
    }),
    name,
  );
};

try {
  phase("requested subject");
  const subject = add("subject", [0, 1, 0], 0);
  const tiles = await subject.ready;
  await bodyRead.promise;
  phase("requested blocker");
  add("blocker", [1, 0, 0], 2);
  await decoderHeld.promise;
  phase("releasing the subject body");

  const clock = performance.now();
  Object.defineProperty(performance, "now", {
    configurable: true,
    value: () => clock,
  });
  try {
    await painted(() => subject.setVisible(false));
    await painted(() => bodyRelease.resolve());
    await painted(() => subject.setVisible(true));
  } finally {
    Reflect.deleteProperty(performance, "now");
  }
  phase("waiting for the subject pixels");
  await painted(
    () => decoderRelease.resolve(),
    () => tiles.stats().renderer.drawnTiles === 1,
  );
  const { data } = await scene.host.readColorPixels();
  let greenPixels = 0;
  for (let i = 0; i < data.length; i += 4)
    if (data[i] === 0 && data[i + 1] === 255 && data[i + 2] === 0)
      greenPixels += 1;
  output.value = JSON.stringify({ deliveries, visible: greenPixels > 0 });
} catch (error) {
  output.value = JSON.stringify({ error: String(error) });
} finally {
  Worker.prototype.postMessage = post;
  output.dataset.ready = "true";
}

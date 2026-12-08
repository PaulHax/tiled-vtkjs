import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";
import triangleSource from "../fixtures/tiles3d-decode/unlit-triangle.gltf?raw";

const measureSlabs = new URLSearchParams(location.search).has("slabs");
const buffers = new Map();
const createBuffer = GPUDevice.prototype.createBuffer;
const destroyBuffer = GPUBuffer.prototype.destroy;
if (measureSlabs) {
  GPUDevice.prototype.createBuffer = function (descriptor) {
    const buffer = createBuffer.call(this, descriptor);
    if (
      descriptor.label === "mesh vertex slab" ||
      descriptor.label === "mesh index slab"
    )
      buffers.set(buffer, descriptor.size);
    return buffer;
  };
  GPUBuffer.prototype.destroy = function () {
    buffers.delete(this);
    return destroyBuffer.call(this);
  };
}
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
        if (name !== "subject" || ++deliveries !== 1 || measureSlabs) {
          return new Response(content);
        }
        return new Response(
          new ReadableStream(
            {
              async pull(controller) {
                bodyRead.resolve();
                await bodyRelease.promise;
                controller.enqueue(new TextEncoder().encode(content));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        );
      },
    }),
    name,
  );
};

const visibleGreen = async () => {
  const { data } = await scene.host.readColorPixels();
  for (let i = 0; i < data.length; i += 4)
    if (data[i] === 0 && data[i + 1] === 255 && data[i + 2] === 0) return true;
  return false;
};
const slabBytes = () =>
  [...buffers.values()].reduce((total, bytes) => total + bytes, 0);

const releaseSlabs = async () => {
  const subject = add("subject", [0, 1, 0], 0);
  const tiles = await subject.ready;
  await painted(
    () => {},
    () => tiles.stats().renderer.drawnTiles === 1,
  );
  const before = {
    visible: await visibleGreen(),
    managed: scene.stats().cacheBytes,
    slabs: slabBytes(),
  };
  await painted(() => {
    subject.setVisible(false);
    scene.setBudgets({ ...scene.host.budgets(), cacheBytes: 0 });
  });
  await painted(
    () => {},
    () => scene.stats().cacheBytes === 0,
  );
  const evicted = {
    visible: await visibleGreen(),
    managed: scene.stats().cacheBytes,
    slabs: slabBytes(),
  };
  subject.release();
  return { before, evicted, released: slabBytes() };
};

const queuedDecode = async () => {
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
  return { deliveries, visible: await visibleGreen() };
};

try {
  output.value = JSON.stringify(
    await (measureSlabs ? releaseSlabs() : queuedDecode()),
  );
} catch (error) {
  output.value = JSON.stringify({ error: String(error) });
} finally {
  Worker.prototype.postMessage = post;
  GPUDevice.prototype.createBuffer = createBuffer;
  GPUBuffer.prototype.destroy = destroyBuffer;
  output.dataset.ready = "true";
}

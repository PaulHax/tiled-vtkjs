import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";
import triangleSource from "../fixtures/tiles3d-decode/unlit-triangle.gltf?raw";

type WorkerEvent = { kind?: string; request?: { contentUrl: string } };

const measureSlabs = new URLSearchParams(location.search).has("slabs");
const bufferList = new Map<GPUBuffer, number>();
const createBuffer = GPUDevice.prototype.createBuffer;
const destroyBuffer = GPUBuffer.prototype.destroy;
if (measureSlabs) {
  GPUDevice.prototype.createBuffer = function (
    this: GPUDevice,
    description: GPUBufferDescriptor,
  ) {
    const buffer = createBuffer.call(this, description);
    if (
      description.label === "mesh vertex slab" ||
      description.label === "mesh index slab"
    )
      bufferList.set(buffer, description.size);
    return buffer;
  };
  GPUBuffer.prototype.destroy = function (this: GPUBuffer) {
    bufferList.delete(this);
    return destroyBuffer.call(this);
  };
}
Object.defineProperty(navigator, "hardwareConcurrency", { value: 2 });
const resultElement = document.querySelector("output")!;
const issues: string[] = [];
const setPhase = (name: string) => (resultElement.dataset.phase = name);
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  background: [0, 0, 0],
  initialCamera: lookAt([0.25, -3, 0.25], [0.25, 0, 0.25], [0, 0, 1], {
    viewportCssPx: [96, 96],
  }),
  assets: decodeAssets({ base: new URL("../dist/", location.href) }),
  onError(error) {
    issues.push(String(error));
    resultElement.value = JSON.stringify({
      error: String(error),
      phase: resultElement.dataset.phase,
    });
    resultElement.dataset.ready = "true";
  },
});
const waitForPaint = (act: () => void, ready = () => true) =>
  new Promise<void>((fulfill, fail) => {
    const off = viewer.onFrame(() => {
      if (!issues.length && !ready()) return;
      off();
      if (issues.length) fail(new Error(issues.join("\n")));
      else fulfill();
    });
    act();
    viewer.invalidate();
  });

const decodePaused = Promise.withResolvers<void>();
const resumeDecode = Promise.withResolvers<void>();
const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (
  this: Worker,
  detail: WorkerEvent,
  ...config: unknown[]
) {
  if (
    detail.kind === "decode" &&
    detail.request &&
    new URL(detail.request.contentUrl).pathname.endsWith("/blocker.gltf")
  ) {
    void resumeDecode.promise.then(() =>
      Reflect.apply(post, this, [detail, ...config]),
    );
    decodePaused.resolve();
  } else {
    Reflect.apply(post, this, [detail, ...config]);
  }
};

const bodyReady = Promise.withResolvers<void>();
const resumeBody = Promise.withResolvers<void>();
let deliveries = 0;
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const addTileset = (name: string, color: readonly number[], x: number) => {
  const gltf = JSON.parse(triangleSource);
  gltf.materials[0].doubleSided = true;
  gltf.materials[0].pbrMetallicRoughness = { baseColorFactor: [...color, 1] };
  const content = JSON.stringify(gltf);
  return viewer.add(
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
                bodyReady.resolve();
                await resumeBody.promise;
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
  const { data } = await viewer.host.readColorPixels();
  for (let i = 0; i < data.length; i += 4)
    if (data[i] === 0 && data[i + 1] === 255 && data[i + 2] === 0) return true;
  return false;
};
const slabBytes = () =>
  [...bufferList.values()].reduce((total, bytes) => total + bytes, 0);

const releaseSlabs = async () => {
  const subject = addTileset("subject", [0, 1, 0], 0);
  const tiles = await subject.ready;
  await waitForPaint(
    () => {},
    () => tiles.stats().renderer.drawnTiles === 1,
  );
  const before = {
    visible: await visibleGreen(),
    managed: viewer.stats().cacheBytes,
    slabs: slabBytes(),
  };
  await waitForPaint(() => {
    subject.setVisible(false);
    const budgets = viewer.host.budgets();
    if (!budgets) throw new Error("Cannot read GPU budgets");
    viewer.setBudgets({ ...budgets, cacheBytes: 0 });
  });
  await waitForPaint(
    () => {},
    () => viewer.stats().cacheBytes === 0,
  );
  const evicted = {
    visible: await visibleGreen(),
    managed: viewer.stats().cacheBytes,
    slabs: slabBytes(),
  };
  subject.release();
  return { before, evicted, released: slabBytes() };
};

const queuedDecode = async () => {
  setPhase("requested subject");
  const subject = addTileset("subject", [0, 1, 0], 0);
  const tiles = await subject.ready;
  await bodyReady.promise;
  setPhase("requested blocker");
  addTileset("blocker", [1, 0, 0], 2);
  await decodePaused.promise;
  setPhase("releasing the subject body");

  const clock = performance.now();
  Object.defineProperty(performance, "now", {
    configurable: true,
    value: () => clock,
  });
  try {
    await waitForPaint(() => subject.setVisible(false));
    await waitForPaint(() => resumeBody.resolve());
    await waitForPaint(() => subject.setVisible(true));
  } finally {
    Reflect.deleteProperty(performance, "now");
  }
  setPhase("waiting for the subject pixels");
  await waitForPaint(
    () => resumeDecode.resolve(),
    () => tiles.stats().renderer.drawnTiles === 1,
  );
  return { deliveries, visible: await visibleGreen() };
};

try {
  resultElement.value = JSON.stringify(
    await (measureSlabs ? releaseSlabs() : queuedDecode()),
  );
} catch (error) {
  resultElement.value = JSON.stringify({ error: String(error) });
} finally {
  Worker.prototype.postMessage = post;
  GPUDevice.prototype.createBuffer = createBuffer;
  GPUBuffer.prototype.destroy = destroyBuffer;
  resultElement.dataset.ready = "true";
}

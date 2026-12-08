import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "__PACKAGE__/scene";
import { lookAt } from "__PACKAGE__/webgpu";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const errors = [];
const query = new URLSearchParams(location.search);
const hiddenFailure = query.has("hiddenFailure");
const triangleBudget = query.has("triangleBudget");
const terminalChild = query.get("terminalChild");
const frustumEntry = query.has("frustumEntry");
const meshFaces = query.get("meshFaces");
const pointCapacity = query.has("pointCapacity");
let onSceneError;
let failWhileHidden = false;
const viewAt = (x, distance) =>
  lookAt([x, 0, distance], [x, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: 2 * Math.atan(0.5),
  });
const camera = frustumEntry ? viewAt(2, 8) : viewAt(0, 2);
const scene = await createStreamingScene({
  container: document.querySelector("#view"),
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera: camera,
  background: [0, 0, 0],
  memory: {
    cacheBytes:
      hiddenFailure || triangleBudget || terminalChild || frustumEntry
        ? 32 * 1024 * 1024
        : 72 * 1024,
  },
  ...(triangleBudget ? { budgets: { triangles: 4 } } : {}),
  onError(error) {
    errors.push(String(error));
    onSceneError?.(error);
  },
});

if (pointCapacity) {
  const device = scene.host.device();
  const limits = device.limits;
  Object.defineProperty(device, "limits", {
    value: new Proxy(limits, {
      get(target, property) {
        return property === "maxStorageBufferBindingSize"
          ? 4096 * 16
          : Reflect.get(target, property, target);
      },
    }),
  });
}

const source = {
  metadata: () => ({ pointCount: 1 }),
  nodes: async () => [
    {
      key: { level: 0, x: 0, y: 0, z: 0 },
      pointCount: 1,
      bounds: { min: [-0.7, -0.1, 0], max: [-0.5, 0.1, 0.2] },
      spacing: 0.1,
      children: [],
    },
  ],
  loadTile: async () => ({
    origin: [0, 0, 0],
    positions: new Float32Array([-0.625, 0, 0.1]),
    rgb: new Uint8Array([255, 0, 0]),
    pointCount: 1,
  }),
};

// Author the glTF Y-up coordinates so its decoded surface lies in scene XY.
const glb = (
  x0,
  x1,
  color,
  texture,
  { unlit = true, doubleSided = true, mirror = false } = {},
) => {
  const positions = new Float32Array([
    x0,
    0,
    0.5,
    x1,
    0,
    0.5,
    x1,
    0,
    -0.5,
    x0,
    0,
    -0.5,
  ]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const texCoords = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const uvOffset = positions.byteLength + indices.byteLength;
  const binary = new Uint8Array(uvOffset + texCoords.byteLength);
  binary.set(new Uint8Array(positions.buffer));
  binary.set(new Uint8Array(indices.buffer), positions.byteLength);
  binary.set(new Uint8Array(texCoords.buffer), uvOffset);
  const document = {
    asset: { version: "2.0" },
    ...(unlit ? { extensionsUsed: ["KHR_materials_unlit"] } : {}),
    buffers: [{ byteLength: binary.byteLength }],
    bufferViews: [
      {
        buffer: 0,
        byteOffset: 0,
        byteLength: positions.byteLength,
        target: 34962,
      },
      {
        buffer: 0,
        byteOffset: positions.byteLength,
        byteLength: indices.byteLength,
        target: 34963,
      },
      {
        buffer: 0,
        byteOffset: uvOffset,
        byteLength: texCoords.byteLength,
        target: 34962,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: "VEC3",
        min: [x0, 0, -0.5],
        max: [x1, 0, 0.5],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: 6,
        type: "SCALAR",
        min: [0],
        max: [3],
      },
      { bufferView: 2, componentType: 5126, count: 4, type: "VEC2" },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: color,
          ...(texture ? { baseColorTexture: { index: 0 } } : {}),
        },
        doubleSided,
        ...(unlit ? { extensions: { KHR_materials_unlit: {} } } : {}),
      },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 2 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    nodes: [{ mesh: 0, ...(mirror ? { scale: [-1, 1, 1] } : {}) }],
    scenes: [{ nodes: [0] }],
    scene: 0,
    ...(texture
      ? {
          textures: [{ source: 0, sampler: 0 }],
          images: [{ uri: texture }],
          samplers: [{ minFilter: 9729, magFilter: 9729 }],
        }
      : {}),
  };
  const json = new TextEncoder().encode(JSON.stringify(document));
  const jsonLength = Math.ceil(json.byteLength / 4) * 4;
  const binaryLength = Math.ceil(binary.byteLength / 4) * 4;
  const result = new ArrayBuffer(12 + 8 + jsonLength + 8 + binaryLength);
  const header = new DataView(result);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, result.byteLength, true);
  header.setUint32(12, jsonLength, true);
  header.setUint32(16, 0x4e4f534a, true);
  const bytes = new Uint8Array(result);
  bytes.fill(32, 20, 20 + jsonLength);
  bytes.set(json, 20);
  header.setUint32(20 + jsonLength, binaryLength, true);
  header.setUint32(24 + jsonLength, 0x004e4942, true);
  bytes.set(binary, 28 + jsonLength);
  return result;
};
// The unlit opaque image exercises a worker-prepared texture that fits a page class.
const bitmap = new OffscreenCanvas(63, 63);
const pixels = bitmap.getContext("2d");
pixels.fillStyle = "#00ff00";
pixels.fillRect(0, 0, bitmap.width, bitmap.height);
const png = new Uint8Array(await (await bitmap.convertToBlob()).arrayBuffer());
const greenTexture =
  "data:image/png;base64," + btoa(String.fromCharCode(...png));
const files = {
  "root.glb":
    meshFaces === "mirrored"
      ? glb(-0.8, -0.1, [0, 1, 0, 1], undefined, {
          unlit: false,
          doubleSided: false,
          mirror: true,
        })
      : meshFaces === "double"
        ? glb(0.1, 0.8, [0, 1, 0, 1], undefined, { unlit: false })
        : glb(0.1, 0.8, [1, 1, 1, 1], greenTexture),
  "left.glb": glb(0.1, 0.45, [0, 0, 1, 1]),
  "right.glb": glb(0.45, 0.8, [0, 0, 1, 1]),
};
const tile = (uri, geometricError, children = []) => ({
  geometricError,
  refine: "REPLACE",
  boundingVolume: { box: [0.45, 0, 0, 0.4, 0, 0, 0, 0.6, 0, 0, 0, 0.1] },
  content: { uri },
  children,
});
const rightChild = tile("right.glb", 0);
if (terminalChild === "empty") delete rightChild.content;
const frustumChild = (file, x) => ({
  ...tile(file, 0),
  boundingVolume: { box: [x, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.1] },
});
const frustumRoot = {
  geometricError: 8,
  refine: "REPLACE",
  boundingVolume: { box: [2, 0, 0, 2.5, 0, 0, 0, 0.5, 0, 0, 0, 0.1] },
  children: [frustumChild("left.glb", 0), frustumChild("right.glb", 4)],
};
if (frustumEntry) {
  files["left.glb"] = glb(-0.5, 0.5, [1, 0, 0, 1]);
  files["right.glb"] = glb(3.5, 4.5, [0, 0, 1, 1]);
}
const requests = [];
const requestedChildren = new Set();
const childGate = Promise.withResolvers();
const meshConfig = {
  url: `${location.origin}/tiles/tileset.json`,
  revision: "packed-fixture",
  tilesetToScene: identity,
  maximumScreenSpaceErrorPx: 1_000_000,
  fetchTileset: async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      asset: { version: "1.1" },
      geometricError: 8,
      root: frustumEntry
        ? frustumRoot
        : tile("root.glb", 8, [tile("left.glb", 0), rightChild]),
    }),
  }),
  fetchContent: async (url, { signal }) => {
    const file = new URL(url).pathname.split("/").at(-1);
    requests.push(file);
    if (file !== "root.glb") {
      requestedChildren.add(file);
      await childGate.promise;
      signal.throwIfAborted();
      if (failWhileHidden) throw new TypeError("Connection interrupted");
    }
    if (file === "right.glb" && terminalChild === "failed")
      return { ok: false, status: 404, statusText: "Not Found" };
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () => files[file].slice(0),
    };
  },
  onError: (error) => errors.push(String(error)),
};

const cloud = scene.add(
  copcPointCloud({
    source,
    presentation: { mode: "fixed", diameterCssPx: 7 },
  }),
);
const tiles = scene.add(tileset3d(meshConfig));
const [point, mesh] = await Promise.all([cloud.ready, tiles.ready]);

const until = (predicate) =>
  new Promise((resolve) => {
    if (predicate()) {
      resolve();
      return;
    }
    const stop = scene.onFrame((_camera, report) => {
      if (!predicate(report) && (terminalChild === "failed" || !errors.length))
        return;
      stop();
      resolve();
    });
    scene.invalidate();
  });
const repaint = () =>
  new Promise((resolve) => {
    const stop = scene.onFrame(() => {
      stop();
      resolve();
    });
    scene.invalidate();
  });
const snapshot = async () => {
  const image = await scene.host.readColorPixels();
  const pixel = (x) => {
    const i = (64 * image.width + x) * 4;
    return Array.from(image.data.subarray(i, i + 4));
  };
  return {
    pixels: { point: pixel(22), mesh: pixel(92) },
    picks: {
      point: point.pick(camera, 22, 64),
      mesh: mesh.pick(camera, 92, 64),
    },
    mesh: mesh.stats(),
    requestedChildren: [...requestedChildren].sort(),
    errors: [...errors],
  };
};
const runBudgetHistory = async (otherFirst) => {
  const requested = Promise.withResolvers();
  const admitted = Promise.withResolvers();
  const otherGeometry = glb(-0.6, -0.3, [1, 0.5, 0, 1]);
  scene.add(
    tileset3d({
      ...meshConfig,
      url: location.origin + "/other/tileset.json",
      fetchTileset: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          asset: { version: "1.1" },
          geometricError: 0,
          root: {
            ...tile("other.glb", 0),
            boundingVolume: {
              box: [-0.45, 0, 0, 0.2, 0, 0, 0, 0.6, 0, 0, 0, 0.1],
            },
          },
        }),
      }),
      fetchContent: async () => {
        requested.resolve();
        await admitted.promise;
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => otherGeometry.slice(0),
        };
      },
    }),
  );
  await requested.promise;

  const waitForCut = (held) =>
    until((report) => {
      const { selectedTiles, renderer } = mesh.stats();
      return (
        !!report &&
        !report.uploadsPending &&
        report.uploadJobs === 0 &&
        scene.stats().requests.pending <= held &&
        selectedTiles > 0 &&
        selectedTiles === renderer.drawnTiles
      );
    });

  if (otherFirst) {
    admitted.resolve();
    await waitForCut(0);
  }
  mesh.setScreenSpaceErrorPx(1);
  childGate.resolve();
  await waitForCut(otherFirst ? 0 : 1);
  const during = await snapshot();
  admitted.resolve();
  await waitForCut(0);
  const after = await snapshot();
  return { during, after };
};

const centerPixel = async () => {
  const image = await scene.host.readColorPixels();
  const offset = (64 * image.width + 64) * 4;
  return Array.from(image.data.subarray(offset, offset + 4));
};

const recordFrustumEntry = async () => {
  childGate.resolve();
  await until(() => mesh.stats().renderer.drawnTiles === 2);
  scene.navigation.setCamera(viewAt(0, 2));
  await until(() => {
    const { drawnTileIds } = mesh.stats().renderer;
    return drawnTileIds.length === 1 && drawnTileIds[0] === "root/0";
  });
  const before = await centerPixel();
  const after = await new Promise((resolve, reject) => {
    const stop = scene.onFrame(() => {
      const { drawnTileIds } = mesh.stats().renderer;
      if (drawnTileIds.join() !== "root/1") return;
      stop();
      void centerPixel().then(resolve, reject);
    });
    scene.navigation.setCamera(viewAt(4, 2));
  });
  return { before, after };
};

const recordLayerFailure = async (phase) => {
  const failure = Promise.withResolvers();
  const broken = () => {
    throw new Error("fixture " + phase + " failure");
  };
  const layer = {
    pass: "opaque",
    prepare: phase === "prepare" ? broken : () => {},
    commit: phase === "commit" ? broken : () => {},
    residentBytes: () => 0,
    releaseGraphicsResources() {},
    dispose() {},
  };
  onSceneError = (error) => failure.resolve(String(error));
  scene.host.addLayer(layer);
  cloud.setVisible(false);
  const reported = await failure.promise;
  const rendered = await snapshot();
  onSceneError = undefined;
  scene.host.removeLayer(layer);
  return { reported, rendered };
};

const recordMeshFaces = async () => {
  const front = (await snapshot()).pixels.mesh;
  if (meshFaces === "mirrored") return { front };
  scene.navigation.setCamera(viewAt(0, -2));
  await repaint();
  const image = await scene.host.readColorPixels();
  const offset = (64 * image.width + 36) * 4;
  return { front, back: Array.from(image.data.subarray(offset, offset + 4)) };
};

const recordPointCapacity = async () => {
  const hierarchy = Promise.withResolvers();
  const extra = await scene.add(
    copcPointCloud({
      source: {
        ...source,
        async nodes() {
          const nodes = await source.nodes();
          hierarchy.resolve();
          return nodes;
        },
      },
    }),
  ).ready;
  await hierarchy.promise;
  await until(
    (report) =>
      !!report &&
      report.uploadJobs === 0 &&
      scene.stats().requests.pending === 0,
  );
  return { ...(await snapshot()), point: point.stats(), extra: extra.stats() };
};

Object.assign(globalThis, {
  packedScene: {
    snapshot,
    recordFrustumEntry,
    recordMeshFaces,
    recordPointCapacity,
    failPrepare: () => recordLayerFailure("prepare"),
    failCommit: () => recordLayerFailure("commit"),
    budgetOtherFirst: () => runBudgetHistory(true),
    budgetOtherLast: () => runBudgetHistory(false),
    status: () => ({
      mesh: mesh.stats(),
      point: point.stats(),
      requests: [...requests],
      requestedChildren: [...requestedChildren],
      cacheBytes: scene.host.resources.cache.bytes,
      cacheSaturated: scene.host.resources.saturated(),
      errors,
    }),
    async root() {
      await until(
        () =>
          point.stats().renderer.drawnPoints > 0 &&
          mesh.stats().renderer.drawnTiles === 1,
      );
      return snapshot();
    },
    async requestRefinement() {
      mesh.setScreenSpaceErrorPx(1);
      await repaint();
      await until(
        () =>
          requestedChildren.size === (terminalChild === "empty" ? 1 : 2) ||
          scene.stats().requests.pending === 0,
      );
      return snapshot();
    },
    async hideAndResume() {
      tiles.setVisible(false);
      await repaint();
      failWhileHidden = true;
      childGate.resolve();
      await until(() => scene.stats().requests.pending === 0);
      failWhileHidden = false;
      tiles.setVisible(true);
      await repaint();
      return snapshot();
    },
    async refined() {
      childGate.resolve();
      await until((report) => {
        const { renderer, selectedTiles } = mesh.stats();
        if (
          renderer.drawnTileIds.length === (terminalChild ? 1 : 2) &&
          !renderer.drawnTileIds.includes("root")
        )
          return true;
        return (
          !!report &&
          selectedTiles === 1 &&
          renderer.drawnTileIds.length === 1 &&
          !report.uploadsPending &&
          report.uploadJobs === 0 &&
          scene.stats().requests.pending === 0
        );
      });
      return snapshot();
    },
    async releasePoint() {
      cloud.release();
      await repaint();
      return snapshot();
    },
    async dispose() {
      tiles.release();
      await repaint();
      const result = await snapshot();
      scene.dispose();
      return result;
    },
  },
});
document.documentElement.dataset.ready = "true";

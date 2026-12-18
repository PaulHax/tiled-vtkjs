import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
  type StreamingScene,
  type TilesetOptions,
} from "tiled-vtkjs/scene";
import type { TileSource } from "tiled-vtkjs/points";
import type { TilesetContentFetch } from "tiled-vtkjs/tiles3d";
import { lookAt, type FrameReport } from "tiled-vtkjs/webgpu";

type SceneLayer = Parameters<StreamingScene["host"]["addLayer"]>[0];
type Tile = {
  geometricError: number;
  refine: "REPLACE";
  boundingVolume: { box: readonly number[] };
  content?: { uri: string };
  children: readonly Tile[];
};
type TileReply = Awaited<ReturnType<TilesetContentFetch>>;

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const reportedErrors: string[] = [];
const query = new URLSearchParams(location.search);
const hiddenFailure = query.has("hiddenFailure");
const triangleBudget = query.has("triangleBudget");
const terminalChild = query.get("terminalChild");
const frustumEntry = query.has("frustumEntry");
const meshFaces = query.get("meshFaces");
const pointCapacity = query.has("pointCapacity");
let recordSceneError: ((error: unknown) => void) | undefined;
let failWhileHidden = false;
const cameraAt = (x: number, distance: number) =>
  lookAt([x, 0, distance], [x, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
    verticalFov: 2 * Math.atan(0.5),
  });
const camera = frustumEntry ? cameraAt(2, 8) : cameraAt(0, 2);
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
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
    reportedErrors.push(String(error));
    recordSceneError?.(error);
  },
});
await viewer.ready();

if (pointCapacity) {
  const device = viewer.host.device();
  if (!device) throw new Error("Scene has no GPU device");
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

const fixtureSource: TileSource = {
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

const glb = (
  pixelX0: number,
  pixelX1: number,
  shade: readonly number[],
  imageTexture?: string,
  { unlit = true, doubleSided = true, mirror = false } = {},
) => {
  const positions = new Float32Array([
    pixelX0,
    0,
    0.5,
    pixelX1,
    0,
    0.5,
    pixelX1,
    0,
    -0.5,
    pixelX0,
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
        min: [pixelX0, 0, -0.5],
        max: [pixelX1, 0, 0.5],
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
          baseColorFactor: shade,
          ...(imageTexture ? { baseColorTexture: { index: 0 } } : {}),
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
    ...(imageTexture
      ? {
          textures: [{ source: 0, sampler: 0 }],
          images: [{ uri: imageTexture }],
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
const bitmap = new OffscreenCanvas(63, 63);
const pixelData = bitmap.getContext("2d")!;
pixelData.fillStyle = "#00ff00";
pixelData.fillRect(0, 0, bitmap.width, bitmap.height);
const png = new Uint8Array(await (await bitmap.convertToBlob()).arrayBuffer());
const greenTexture =
  "data:image/png;base64," + btoa(String.fromCharCode(...png));
const paths: Record<string, ArrayBuffer> = {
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
const mapTile = (
  uri: string,
  geometricError: number,
  childNodes: readonly Tile[] = [],
): Tile => ({
  geometricError,
  refine: "REPLACE",
  boundingVolume: { box: [0.45, 0, 0, 0.4, 0, 0, 0, 0.6, 0, 0, 0, 0.1] },
  content: { uri },
  children: childNodes,
});
const rightChild = mapTile("right.glb", 0);
if (terminalChild === "empty") delete rightChild.content;
const childInFrustum = (file: string, x: number): Tile => ({
  ...mapTile(file, 0),
  boundingVolume: { box: [x, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.1] },
});
const rootInFrustum: Tile = {
  geometricError: 8,
  refine: "REPLACE",
  boundingVolume: { box: [2, 0, 0, 2.5, 0, 0, 0, 0.5, 0, 0, 0, 0.1] },
  children: [childInFrustum("left.glb", 0), childInFrustum("right.glb", 4)],
};
if (frustumEntry) {
  paths["left.glb"] = glb(-0.5, 0.5, [1, 0, 0, 1]);
  paths["right.glb"] = glb(3.5, 4.5, [0, 0, 1, 1]);
}
const tileRequests: string[] = [];
const requestedChildIds = new Set<string>();
const childRequestGate = Promise.withResolvers<void>();
const meshTileset: TilesetOptions = {
  url: `${location.origin}/tiles/tileset.json`,
  revision: "packed-fixture",
  tilesetToScene: identity,
  maximumScreenSpaceErrorPx: 1_000_000,
  fetchTileset: async () =>
    Response.json({
      asset: { version: "1.1" },
      geometricError: 8,
      root: frustumEntry
        ? rootInFrustum
        : mapTile("root.glb", 8, [mapTile("left.glb", 0), rightChild]),
    }),
  fetchContent: async (href, { signal: abortSignal }): Promise<TileReply> => {
    const fixturePath = new URL(href).pathname.split("/").at(-1)!;
    tileRequests.push(fixturePath);
    if (fixturePath !== "root.glb") {
      requestedChildIds.add(fixturePath);
      await childRequestGate.promise;
      abortSignal.throwIfAborted();
      if (failWhileHidden) throw new TypeError("Connection interrupted");
    }
    if (fixturePath === "right.glb" && terminalChild === "failed")
      return {
        ok: false,
        status: 404,
        statusText: "Not Found",
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () => paths[fixturePath]!.slice(0),
    };
  },
  onError: (error) => reportedErrors.push(String(error)),
};

const cloud = viewer.add(
  copcPointCloud({
    source: fixtureSource,
    presentation: { mode: "fixed", diameterCssPx: 7 },
  }),
);
const tileSet = viewer.add(tileset3d(meshTileset));
const [point, meshData] = await Promise.all([cloud.ready, tileSet.ready]);

const waitForReport = (predicate: (report?: FrameReport) => boolean) =>
  new Promise<void>((fulfill) => {
    if (predicate()) {
      fulfill();
      return;
    }
    const stop = viewer.onFrame((_camera, report) => {
      if (
        !predicate(report) &&
        (terminalChild === "failed" || !reportedErrors.length)
      )
        return;
      stop();
      fulfill();
    });
    viewer.invalidate();
  });
const repaint = () =>
  new Promise<void>((fulfill) => {
    const stop = viewer.onFrame(() => {
      stop();
      fulfill();
    });
    viewer.invalidate();
  });
const captureState = async () => {
  const image = await viewer.host.readColorPixels();
  const pixel = (pixelX: number) => {
    const i = (64 * image.width + pixelX) * 4;
    return Array.from(image.data.subarray(i, i + 4));
  };
  return {
    pixels: { point: pixel(22), mesh: pixel(92) },
    picks: {
      point: point.pick(camera, 22, 64),
      mesh: meshData.pick(camera, 92, 64),
    },
    mesh: meshData.stats(),
    requestedChildren: [...requestedChildIds].sort(),
    errors: [...reportedErrors],
  };
};
const replayBudgets = async (otherFirst: boolean) => {
  const requested = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const otherGeometry = glb(-0.6, -0.3, [1, 0.5, 0, 1]);
  viewer.add(
    tileset3d({
      ...meshTileset,
      url: location.origin + "/other/tileset.json",
      fetchTileset: async () =>
        Response.json({
          asset: { version: "1.1" },
          geometricError: 0,
          root: {
            ...mapTile("other.glb", 0),
            boundingVolume: {
              box: [-0.45, 0, 0, 0.2, 0, 0, 0, 0.6, 0, 0, 0, 0.1],
            },
          },
        }),
      fetchContent: async () => {
        requested.resolve();
        await admitted.promise;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          arrayBuffer: async () => otherGeometry.slice(0),
        };
      },
    }),
  );
  await requested.promise;

  const waitForCut = (blocked: number) =>
    waitForReport((report) => {
      const { selectedTiles, renderer } = meshData.stats();
      return (
        !!report &&
        !report.uploadsPending &&
        report.uploadJobs === 0 &&
        viewer.stats().requests.pending <= blocked &&
        selectedTiles > 0 &&
        selectedTiles === renderer.drawnTiles
      );
    });

  if (otherFirst) {
    admitted.resolve();
    await waitForCut(0);
  }
  meshData.setScreenSpaceErrorPx(1);
  childRequestGate.resolve();
  await waitForCut(otherFirst ? 0 : 1);
  const during = await captureState();
  admitted.resolve();
  await waitForCut(0);
  const after = await captureState();
  return { during, after };
};

const centerPixel = async () => {
  const image = await viewer.host.readColorPixels();
  const offset = (64 * image.width + 64) * 4;
  return Array.from(image.data.subarray(offset, offset + 4));
};

const recordFrustumEntry = async () => {
  childRequestGate.resolve();
  await waitForReport(() => meshData.stats().renderer.drawnTiles === 2);
  viewer.navigation.setCamera(cameraAt(0, 2));
  await waitForReport(() => {
    const { drawnTileIds } = meshData.stats().renderer;
    return drawnTileIds.length === 1 && drawnTileIds[0] === "root/0";
  });
  const before = await centerPixel();
  const updated = await new Promise<number[]>((resolve, reject) => {
    const stop = viewer.onFrame(() => {
      const { drawnTileIds } = meshData.stats().renderer;
      if (drawnTileIds.join() !== "root/1") return;
      stop();
      void centerPixel().then(resolve, reject);
    });
    viewer.navigation.setCamera(cameraAt(4, 2));
  });
  return { before, after: updated };
};

const captureLayerFailure = async (phase: "prepare" | "commit") => {
  const problem = Promise.withResolvers<string>();
  const broken = () => {
    throw new Error("fixture " + phase + " failure");
  };
  const mapLayer: SceneLayer = {
    pass: "opaque",
    prepare: phase === "prepare" ? broken : () => {},
    commit: phase === "commit" ? broken : () => {},
    residentBytes: () => 0,
    releaseGraphicsResources() {},
    dispose() {},
  };
  recordSceneError = (error) => problem.resolve(String(error));
  viewer.host.addLayer(mapLayer);
  cloud.setVisible(false);
  const reported = await problem.promise;
  const rendered = await captureState();
  recordSceneError = undefined;
  viewer.host.removeLayer(mapLayer);
  return { reported, rendered };
};

const recordMeshFaces = async () => {
  const front = (await captureState()).pixels.mesh;
  if (meshFaces === "mirrored") return { front };
  viewer.navigation.setCamera(cameraAt(0, -2));
  await repaint();
  const image = await viewer.host.readColorPixels();
  const offset = (64 * image.width + 36) * 4;
  return { front, back: Array.from(image.data.subarray(offset, offset + 4)) };
};

const recordPointCapacity = async () => {
  const tileHierarchy = Promise.withResolvers<void>();
  const extra = await viewer.add(
    copcPointCloud({
      source: {
        ...fixtureSource,
        async nodes(keyName, config) {
          const nodes = await fixtureSource.nodes(keyName, config);
          tileHierarchy.resolve();
          return nodes;
        },
      },
    }),
  ).ready;
  await tileHierarchy.promise;
  await waitForReport(
    (report) =>
      !!report &&
      report.uploadJobs === 0 &&
      viewer.stats().requests.pending === 0,
  );
  return {
    ...(await captureState()),
    point: point.stats(),
    extra: extra.stats(),
  };
};

const packedView = {
  snapshot: captureState,
  recordFrustumEntry,
  recordMeshFaces,
  recordPointCapacity,
  failPrepare: () => captureLayerFailure("prepare"),
  failCommit: () => captureLayerFailure("commit"),
  budgetOtherFirst: () => replayBudgets(true),
  budgetOtherLast: () => replayBudgets(false),
  status: () => ({
    mesh: meshData.stats(),
    point: point.stats(),
    requests: [...tileRequests],
    requestedChildren: [...requestedChildIds],
    cacheBytes: viewer.host.resources.cache.bytes,
    cacheSaturated: viewer.host.resources.saturated(),
    errors: reportedErrors,
  }),
  async root() {
    await waitForReport(
      () =>
        point.stats().renderer.drawnPoints > 0 &&
        meshData.stats().renderer.drawnTiles === 1,
    );
    return captureState();
  },
  async translateRoot() {
    const count = tileRequests.length;
    meshData.setVerticalOffset(-0.1);
    await repaint();
    const moved = await captureState();
    meshData.setVerticalOffset(0);
    await repaint();
    return {
      moved,
      restored: await captureState(),
      requests: tileRequests.slice(count),
    };
  },
  async requestRefinement() {
    meshData.setScreenSpaceErrorPx(1);
    await repaint();
    await waitForReport(
      () =>
        requestedChildIds.size === (terminalChild === "empty" ? 1 : 2) ||
        viewer.stats().requests.pending === 0,
    );
    return captureState();
  },
  async hideAndResume() {
    tileSet.setVisible(false);
    await repaint();
    failWhileHidden = true;
    childRequestGate.resolve();
    await waitForReport(() => viewer.stats().requests.pending === 0);
    failWhileHidden = false;
    tileSet.setVisible(true);
    await repaint();
    return captureState();
  },
  async refined() {
    childRequestGate.resolve();
    await waitForReport((summary) => {
      const { renderer: sceneRenderer, selectedTiles } = meshData.stats();
      if (
        sceneRenderer.drawnTileIds.length === (terminalChild ? 1 : 2) &&
        !sceneRenderer.drawnTileIds.includes("root")
      )
        return true;
      return (
        !!summary &&
        selectedTiles === 1 &&
        sceneRenderer.drawnTileIds.length === 1 &&
        !summary.uploadsPending &&
        summary.uploadJobs === 0 &&
        viewer.stats().requests.pending === 0
      );
    });
    return captureState();
  },
  async releasePoint() {
    cloud.release();
    await repaint();
    return captureState();
  },
  async dispose() {
    tileSet.release();
    await repaint();
    const observed = await captureState();
    viewer.dispose();
    return observed;
  },
};
export type PackedScene = typeof packedView;
Object.assign(globalThis, { packedScene: packedView });
document.documentElement.dataset.ready = "true";

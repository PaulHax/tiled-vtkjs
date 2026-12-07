import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";
import { gaussianGlb } from "../fixtures/gaussianGlb";
import triangleSource from "../fixtures/tiles3d-decode/unlit-triangle.gltf?raw";

import {
  makeSubtreeFixture,
  SUBTREE_METADATA_SCHEMA,
} from "../fixtures/subtreeFixture";

const output = document.querySelector("output");
const view = (eye, up) =>
  lookAt(eye, [0, 0, 0], up, {
    viewportCssPx: [96, 96],
  });
const near = view([0, -3, 0], [0, 0, 1]);
const mode = new URLSearchParams(location.search).get("test");
const failures = [];
const scene = await createStreamingScene({
  container: document.querySelector("#view"),
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera:
    mode !== "first" && mode !== "replacement"
      ? near
      : view([0, 0, 300], [0, 1, 0]),
  assets: decodeAssets({ base: new URL("../dist/", location.href) }),
  onError(error) {
    failures.push(String(error));
    output.value = JSON.stringify({ failures });
    output.dataset.ready = "true";
  },
});
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const painted = (act = () => {}, ready = () => true) =>
  new Promise((resolve) => {
    const off = scene.onFrame((_camera, report) => {
      if (!ready(report)) return;
      off();
      resolve();
    });
    act();
    scene.invalidate();
  });

const siblingOrder = async () => {
  const observed = [];
  const finished = Promise.withResolvers();
  const tile = (name, sphere, geometricError, children) => ({
    boundingVolume: { sphere },
    content: { uri: name + ".gltf" },
    geometricError,
    children,
  });
  const root = {
    boundingVolume: { sphere: [0, 0, 0, 20] },
    geometricError: 4,
    refine: "REPLACE",
    children: [
      tile("sibling", [10, 0, 0, 1], 0),
      {
        boundingVolume: { sphere: [0, 0, 0, 2] },
        geometricError: 3,
        children: [tile("detail", [0.25, 0, 0.25, 0.3], 0)],
      },
    ],
  };
  await scene.add(
    tileset3d({
      url: new URL("sibling-order.json", location.href).href,
      tilesetToScene: identity,
      fetchTileset: async () =>
        Response.json({ asset: { version: "1.1" }, geometricError: 4, root }),
      fetchContent: async (url) => {
        const name = new URL(url).pathname.split("/").at(-1);
        observed.push(name);
        if (observed.length === 2) finished.resolve();
        return new Response(triangleSource);
      },
    }),
  ).ready;
  await finished.promise;
  return observed;
};

const coveredGroupOrder = async () => {
  const observed = [];
  const finished = Promise.withResolvers();
  const root = {
    boundingVolume: { sphere: [0, 0, 0, 3] },
    geometricError: 4,
    refine: "REPLACE",
    content: { uri: "root.gltf" },
    children: [
      {
        boundingVolume: { sphere: [0.65, 0, 0, 0.6] },
        geometricError: 2,
        children: [
          {
            boundingVolume: { sphere: [0.65, 0, 0, 0.6] },
            geometricError: 0,
            content: { uri: "outer.gltf" },
          },
        ],
      },
      {
        boundingVolume: { sphere: [0, 0, 0, 1] },
        geometricError: 4,
        children: [
          {
            boundingVolume: { sphere: [0, 0, 0, 1] },
            geometricError: 4,
            children: [
              {
                boundingVolume: { sphere: [0, 0, 0, 1] },
                geometricError: 0,
                content: { uri: "foreground.gltf" },
              },
            ],
          },
        ],
      },
    ],
  };
  const member = await scene.add(
    tileset3d({
      url: new URL("replacement.json", location.href).href,
      tilesetToScene: identity,
      fetchTileset: async () =>
        Response.json({ asset: { version: "1.1" }, geometricError: 4, root }),
      fetchContent: async (url) => {
        observed.push(new URL(url).pathname.split("/").at(-1));
        if (observed.length === 3) finished.resolve();
        return new Response(triangleSource);
      },
    }),
  ).ready;
  await painted(
    () => {},
    () => member.stats().renderer.drawnTiles === 1,
  );
  scene.navigation.setCamera(near);
  await finished.promise;
  return observed;
};

const firstPassOrder = async () => {
  const observed = [];
  const rootFetched = Promise.withResolvers();
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, ...options) => {
    const path = new URL(typeof input === "string" ? input : input.url)
      .pathname;
    if (!path.startsWith("/test-elevation/")) return fetch(input, ...options);
    observed.push(path.replace("/test-elevation/", ""));
    rootFetched.resolve();
    return new Promise(() => {});
  };
  const terrain = terrainRgb({
    url: location.origin + "/test-elevation/{z}/{x}/{y}",
    maxZoom: 1,
    tileSize: 4,
  });
  try {
    await scene.add(globe({ terrain, maximumPatches: 1, maximumZoom: 1 }))
      .ready;
    await rootFetched.promise;
    await painted();
    return observed;
  } finally {
    globalThis.fetch = fetch;
  }
};

const implicitResult = async () => {
  const fullBox = [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 1];
  const subtree = (root) => {
    const active = root ? [0, 1, 5, 21] : [0];
    return makeSubtreeFixture({
      subtreeLevels: 4,
      tileAvailability: Array.from({ length: 85 }, (_, index) =>
        active.includes(index),
      ),
      contentAvailability: Array.from(
        { length: 85 },
        (_, index) => index === 0,
      ),
      childSubtreeAvailability: Array.from(
        { length: 256 },
        (_, index) => root && index < 2,
      ),
      boxes: new Map(active.map((index) => [index, fullBox])),
    });
  };
  const workerRequests = [];
  const path = (url) => new URL(url).pathname;
  const key = (url) => path(url).split("/subtrees/")[1];
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...options) {
    const url = message.request?.contentUrl;
    if (message.kind === "decode" && url && path(url).endsWith(".subtree"))
      workerRequests.push(key(url));
    post.call(this, message, ...options);
  };
  const errors = [];
  const fetched = new Set();
  try {
    const member = await scene.add(
      tileset3d({
        url: new URL("implicit.json", location.href).href,
        tilesetToScene: identity,
        maximumScreenSpaceErrorPx: 1,
        fetchTileset: async () =>
          Response.json({
            asset: { version: "1.1" },
            schema: SUBTREE_METADATA_SCHEMA,
            geometricError: 5,
            root: {
              boundingVolume: { box: fullBox },
              refine: "REPLACE",
              geometricError: 5,
              content: { uri: "tiles/{level}/{x}/{y}.glb" },
              implicitTiling: {
                subdivisionScheme: "QUADTREE",
                subtreeLevels: 4,
                availableLevels: 5,
                subtrees: { uri: "subtrees/{level}/{x}/{y}.subtree" },
              },
            },
          }),
        fetchSubtree: async (url) => {
          const file = key(url);
          fetched.add(file);
          output.dataset.subtrees = JSON.stringify([...fetched]);
          if (file === "4/0/0.subtree")
            return new Response(null, { status: 404 });
          return new Response(subtree(file === "0/0/0.subtree"));
        },
        fetchContent: async () => new Response(triangleSource),
        onError(error) {
          errors.push(String(error));
          output.dataset.subtreeErrors = JSON.stringify(errors);
        },
      }),
    ).ready;
    await painted(
      () => {},
      (report) =>
        report.uploadJobs === 0 &&
        !report.uploadsPending &&
        scene.stats().requests.pending === 0 &&
        (member.stats().renderer.drawnTiles > 0 || errors.length > 0) &&
        member.stats().selectedTiles === member.stats().renderer.drawnTiles,
    );
    return {
      drawn: member.stats().renderer.drawnTileIds,
      errors,
      workerRequests,
      fetched: [...fetched],
    };
  } finally {
    Worker.prototype.postMessage = post;
  }
};

const visibleMemory = async () => {
  const root = {
    boundingVolume: { sphere: [0, 0, 0, 2] },
    geometricError: 0,
    refine: "REPLACE",
    content: { uri: "triangle.gltf" },
  };
  const members = await Promise.all(
    ["east", "west"].map(
      (id) =>
        scene.add(
          tileset3d({
            url: new URL(id + ".json", location.href).href,
            tilesetToScene: identity,
            fetchTileset: async () =>
              Response.json({
                asset: { version: "1.1" },
                geometricError: 0,
                root,
              }),
            fetchContent: async () => new Response(triangleSource),
          }),
          id,
        ).ready,
    ),
  );
  const bothDrawn = () =>
    members.every((member) => member.stats().renderer.drawnTiles === 1);
  await painted(() => {}, bothDrawn);
  const before = scene.stats();
  await painted(
    () => scene.setBudgets({ ...scene.host.budgets(), cacheBytes: 1 }),
    bothDrawn,
  );
  const after = scene.stats();
  return {
    before: before.cacheOverageBytes,
    after: after.cacheOverageBytes,
    limit: after.cacheLimitBytes,
    total: after.cacheBytes,
    members: after.cacheBytesByMember,
  };
};

const physicalGaussianCapacity = async () => {
  const device = scene.host.device();
  const limits = device.limits;
  Object.defineProperty(device, "limits", {
    value: new Proxy(limits, {
      get(target, property) {
        return property === "maxStorageBufferBindingSize"
          ? 4096 * 64
          : Reflect.get(target, property, target);
      },
    }),
  });
  scene.navigation.setCamera(view([0, 0, 2], [0, 1, 0]));
  const errors = [];
  const addGaussian = (name, red) =>
    scene.add(
      tileset3d({
        url: new URL(name + ".json", location.href).href,
        tilesetToScene: identity,
        fetchTileset: async () =>
          Response.json({
            asset: { version: "1.1" },
            geometricError: 0,
            root: {
              boundingVolume: { sphere: [0, 0, 0, 1] },
              refine: "REPLACE",
              geometricError: 0,
              content: { uri: name + ".glb" },
            },
          }),
        fetchContent: async () =>
          new Response(
            gaussianGlb({
              mutate(_json, arrays) {
                arrays.get("POSITION").fill(0);
                arrays.get("KHR_gaussian_splatting:SCALE").fill(0.25);
                arrays.get("KHR_gaussian_splatting:OPACITY").fill(0.9);
                arrays
                  .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")
                  .set(
                    Array.from({ length: 3 }, () =>
                      red ? [4, -2, -2] : [-2, 4, -2],
                    ).flat(),
                  );
              },
            }),
          ),
        onError: (error) => errors.push(String(error)),
      }),
    );
  const red = await addGaussian("red", true).ready;
  await painted(
    () => {},
    () => red.stats().renderer.drawnSplats > 0,
  );
  const sample = async () => {
    const { data, width, height } = await scene.host.readColorPixels();
    const i = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return Array.from(data.subarray(i, i + 3));
  };
  const before = await sample();
  const green = await addGaussian("green", false).ready;
  await painted(
    () => {},
    (report) =>
      report.uploadJobs === 0 &&
      green.stats().sourceState === "ready" &&
      green.stats().pending === 0,
  );
  return {
    before,
    saturated: await sample(),
    errors,
    drawn: green.stats().renderer.drawnSplats,
  };
};

try {
  const result =
    mode === "implicit"
      ? await implicitResult()
      : mode === "memory"
        ? await visibleMemory()
        : mode === "gaussian"
          ? await physicalGaussianCapacity()
          : {
              requests: await (mode === "sibling"
                ? siblingOrder()
                : mode === "replacement"
                  ? coveredGroupOrder()
                  : firstPassOrder()),
              failures,
            };
  output.value = JSON.stringify(result);
} catch (error) {
  output.value = JSON.stringify({ error: String(error) });
} finally {
  output.dataset.ready = "true";
}

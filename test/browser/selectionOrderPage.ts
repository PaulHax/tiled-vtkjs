import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  tileset3d,
} from "../../src/scene/index";
import { lookAt, type FrameReport, type Vec3 } from "../../src/webgpu/index";
import { gaussianGlb } from "../fixtures/gaussianGlb";
import triangleSource from "../fixtures/tiles3d-decode/unlit-triangle.gltf?raw";

import {
  makeSubtreeFixture,
  SUBTREE_METADATA_SCHEMA,
} from "../fixtures/subtreeFixture";

type GlobeTile = {
  boundingVolume: { sphere: readonly number[] };
  content: { uri: string };
  geometricError: number;
  children?: readonly GlobeTile[];
};
type WorkerEvent = { kind?: string; request?: { contentUrl?: string } };

const resultElement = document.querySelector("output")!;
const sceneView = (eye: Vec3, up: Vec3) =>
  lookAt(eye, [0, 0, 0], up, {
    viewportCssPx: [96, 96],
  });
const near = sceneView([0, -3, 0], [0, 0, 1]);
const mode = new URLSearchParams(location.search).get("test");
const issues: string[] = [];
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera:
    mode !== "first" && mode !== "replacement"
      ? near
      : sceneView([0, 0, 300], [0, 1, 0]),
  assets: decodeAssets({ base: new URL("../dist/", location.href) }),
  onError(error) {
    issues.push(String(error));
    resultElement.value = JSON.stringify({ failures: issues });
    resultElement.dataset.ready = "true";
  },
});
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const painted = (
  act: () => void = () => {},
  ready: (summary: FrameReport) => boolean = () => true,
) =>
  new Promise<void>((fulfill) => {
    const off = viewer.onFrame((_camera, report) => {
      if (!ready(report)) return;
      off();
      fulfill();
    });
    act();
    viewer.invalidate();
  });

const splatSiblings = async () => {
  const requests: string[] = [];
  const warmed = Promise.withResolvers<void>();
  const child = (x: number, uri: string) => ({
    boundingVolume: { sphere: [x, 0, 0, 1] },
    geometricError: 0,
    content: { uri },
  });
  const root = {
    boundingVolume: { sphere: [0, 0, 0, 12] },
    refine: "REPLACE",
    geometricError: 24,
    content: { uri: "root.glb" },
    children: [
      child(10, "east.glb"),
      child(3.25, "edge.glb"),
      child(0, "center.glb"),
    ],
  };
  const member = await viewer.add(
    tileset3d({
      url: new URL("splats.json", location.href).href,
      tilesetToScene: identity,
      fetchTileset: async () =>
        Response.json({ asset: { version: "1.1" }, geometricError: 24, root }),
      fetchContent: async (url: string) => {
        const name = new URL(url).pathname.split("/").at(-1)!;
        requests.push(name);
        if (name === "edge.glb") warmed.resolve();
        return new Response(
          gaussianGlb({ count: name === "root.glb" ? 3 : 6 }),
        );
      },
    }),
  ).ready;
  viewer.host.beginInteraction();
  await painted(
    () => {},
    () => member.stats().renderer.drawnSplats === 6,
  );
  const initial = requests.slice();
  viewer.host.endInteraction();
  await warmed.promise;
  await painted(
    () => viewer.navigation.setCamera(sceneView([0, -40, 0], [0, 0, 1])),
    () => member.stats().renderer.drawnSplats === 18,
  );
  return { initial, requests, failures: issues };
};

const siblingOrder = async () => {
  const observedValues: (string | undefined)[] = [];
  const finished = Promise.withResolvers<void>();
  const mapTile = (
    fieldName: string,
    sphere: readonly number[],
    geometricError: number,
    children?: readonly GlobeTile[],
  ): GlobeTile => ({
    boundingVolume: { sphere },
    content: { uri: fieldName + ".gltf" },
    geometricError,
    children,
  });
  const root = {
    boundingVolume: { sphere: [0, 0, 0, 20] },
    geometricError: 4,
    refine: "REPLACE",
    children: [
      mapTile("sibling", [10, 0, 0, 1], 0),
      {
        boundingVolume: { sphere: [0, 0, 0, 2] },
        geometricError: 3,
        children: [mapTile("detail", [0.25, 0, 0.25, 0.3], 0)],
      },
    ],
  };
  await viewer.add(
    tileset3d({
      url: new URL("sibling-order.json", location.href).href,
      tilesetToScene: identity,
      fetchTileset: async () =>
        Response.json({ asset: { version: "1.1" }, geometricError: 4, root }),
      fetchContent: async (resourceUrl: string) => {
        const name = new URL(resourceUrl).pathname.split("/").at(-1);
        observedValues.push(name);
        if (observedValues.length === 2) finished.resolve();
        return new Response(triangleSource);
      },
    }),
  ).ready;
  await finished.promise;
  return observedValues;
};

const coveredGroupOrder = async () => {
  const observedValues: (string | undefined)[] = [];
  const finished = Promise.withResolvers<void>();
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
  const member = await viewer.add(
    tileset3d({
      url: new URL("replacement.json", location.href).href,
      tilesetToScene: identity,
      fetchTileset: async () =>
        Response.json({ asset: { version: "1.1" }, geometricError: 4, root }),
      fetchContent: async (resourceUrl: string) => {
        observedValues.push(new URL(resourceUrl).pathname.split("/").at(-1));
        if (observedValues.length === 3) finished.resolve();
        return new Response(triangleSource);
      },
    }),
  ).ready;
  await painted(
    () => {},
    () => member.stats().renderer.drawnTiles === 1,
  );
  viewer.navigation.setCamera(near);
  await finished.promise;
  return observedValues;
};

const firstPassOrder = async () => {
  const observedValues: string[] = [];
  const rootLoaded = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  globalThis.fetch = (sourceData: RequestInfo | URL, config?: RequestInit) => {
    const filePath = new URL(
      sourceData instanceof Request ? sourceData.url : sourceData,
    ).pathname;
    if (!filePath.startsWith("/test-elevation/"))
      return fetch(sourceData, config);
    observedValues.push(filePath.replace("/test-elevation/", ""));
    rootLoaded.resolve();
    return new Promise(() => {});
  };
  const terrain = terrainRgb({
    url: location.origin + "/test-elevation/{z}/{x}/{y}",
    maxZoom: 1,
    tileSize: 4,
  });
  try {
    await viewer.add(globe({ terrain, maximumPatches: 1, maximumZoom: 1 }))
      .ready;
    await rootLoaded.promise;
    await painted();
    return observedValues;
  } finally {
    globalThis.fetch = fetch;
  }
};

const implicitResult = async () => {
  const fullBox = [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 1];
  const subtree = (rootNode: boolean) => {
    const active = rootNode ? [0, 1, 5, 21] : [0];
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
        (_, index) => rootNode && index < 2,
      ),
      boxes: new Map(active.map((index) => [index, fullBox])),
    });
  };
  const workerFetches: (string | undefined)[] = [];
  const filePath = (url: string) => new URL(url).pathname;
  const keyName = (url: string) => filePath(url).split("/subtrees/")[1];
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (
    this: Worker,
    detail: WorkerEvent,
    ...config: unknown[]
  ) {
    const url = detail.request?.contentUrl;
    if (detail.kind === "decode" && url && filePath(url).endsWith(".subtree"))
      workerFetches.push(keyName(url));
    Reflect.apply(post, this, [detail, ...config]);
  };
  const reportedErrors: string[] = [];
  const downloaded = new Set<string | undefined>();
  try {
    const member = await viewer.add(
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
        fetchSubtree: async (resourceUrl: string) => {
          const file = keyName(resourceUrl);
          downloaded.add(file);
          resultElement.dataset.subtrees = JSON.stringify([...downloaded]);
          if (file === "4/0/0.subtree")
            return new Response(null, { status: 404 });
          return new Response(subtree(file === "0/0/0.subtree"));
        },
        fetchContent: async () => new Response(triangleSource),
        onError(error) {
          reportedErrors.push(String(error));
          resultElement.dataset.subtreeErrors = JSON.stringify(reportedErrors);
        },
      }),
    ).ready;
    await painted(
      () => {},
      (report) =>
        report.uploadJobs === 0 &&
        !report.uploadsPending &&
        viewer.stats().requests.pending === 0 &&
        (member.stats().renderer.drawnTiles > 0 || reportedErrors.length > 0) &&
        member.stats().selectedTiles === member.stats().renderer.drawnTiles,
    );
    return {
      drawn: member.stats().renderer.drawnTileIds,
      errors: reportedErrors,
      workerRequests: workerFetches,
      fetched: [...downloaded],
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
        viewer.add(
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
  const before = viewer.stats();
  await painted(() => {
    const budgets = viewer.host.budgets();
    if (!budgets) throw new Error("Cannot read GPU budgets");
    viewer.setBudgets({ ...budgets, cacheBytes: 1 });
  }, bothDrawn);
  const after = viewer.stats();
  return {
    before: before.cacheOverageBytes,
    after: after.cacheOverageBytes,
    limit: after.cacheLimitBytes,
    total: after.cacheBytes,
    members: after.cacheBytesByMember,
  };
};

const physicalGaussianCapacity = async () => {
  await viewer.ready();
  const device = viewer.host.device();
  if (!device) throw new Error("Scene has no GPU device");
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
  viewer.navigation.setCamera(sceneView([0, 0, 2], [0, 1, 0]));
  const reportedErrors: string[] = [];
  const addGaussian = (fieldName: string, red: boolean) =>
    viewer.add(
      tileset3d({
        url: new URL(fieldName + ".json", location.href).href,
        tilesetToScene: identity,
        fetchTileset: async () =>
          Response.json({
            asset: { version: "1.1" },
            geometricError: 0,
            root: {
              boundingVolume: { sphere: [0, 0, 0, 1] },
              refine: "REPLACE",
              geometricError: 0,
              content: { uri: fieldName + ".glb" },
            },
          }),
        fetchContent: async () =>
          new Response(
            gaussianGlb({
              mutate(_json, components) {
                components.get("POSITION")!.fill(0);
                components.get("KHR_gaussian_splatting:SCALE")!.fill(0.25);
                components.get("KHR_gaussian_splatting:OPACITY")!.fill(0.9);
                components
                  .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
                  .set(
                    Array.from({ length: 3 }, () =>
                      red ? [4, -2, -2] : [-2, 4, -2],
                    ).flat(),
                  );
              },
            }),
          ),
        onError: (error) => reportedErrors.push(String(error)),
      }),
    );
  const redLayer = addGaussian("red", true);
  const red = await redLayer.ready;
  await painted(
    () => {},
    () => red.stats().renderer.drawnSplats > 0,
  );
  const sample = async () => {
    while (viewer.stats().loop?.running)
      await new Promise(requestAnimationFrame);
    const { data, width, height } = await viewer.host.readColorPixels();
    const i = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return Array.from(data.subarray(i, i + 3));
  };
  const before = await sample();
  const green = await addGaussian("green", false).ready;
  await painted(
    () => {},
    () => reportedErrors.length > 0,
  );
  const saturated = await sample();
  const drawn = green.stats().renderer.drawnSplats;
  redLayer.setVisible(false);
  return {
    before,
    saturated,
    errors: reportedErrors,
    drawn,
    recovered: await sample(),
  };
};

try {
  const result =
    mode === "splats"
      ? await splatSiblings()
      : mode === "implicit"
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
                failures: issues,
              };
  resultElement.value = JSON.stringify(result);
} catch (error) {
  resultElement.value = JSON.stringify({ error: String(error) });
} finally {
  resultElement.dataset.ready = "true";
}

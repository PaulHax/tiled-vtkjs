import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";
import triangleSource from "../fixtures/tiles3d-decode/unlit-triangle.gltf?raw";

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
  initialCamera: mode === "sibling" ? near : view([0, 0, 300], [0, 1, 0]),
  assets: decodeAssets({ base: new URL("../dist/", location.href) }),
  onError(error) {
    failures.push(String(error));
    output.value = JSON.stringify({ failures });
    output.dataset.ready = "true";
  },
});
const painted = (act = () => {}, ready = () => true) =>
  new Promise((resolve) => {
    const off = scene.onFrame(() => {
      if (!ready()) return;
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
      tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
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

try {
  const requests = await (mode === "sibling"
    ? siblingOrder()
    : firstPassOrder());
  output.value = JSON.stringify({ requests, failures });
} catch (error) {
  output.value = JSON.stringify({ error: String(error) });
} finally {
  output.dataset.ready = "true";
}

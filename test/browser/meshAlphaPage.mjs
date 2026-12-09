import { createSceneHost } from "../../src/webgpu/sceneHost";
import { lookAt } from "../../src/core/sceneCamera";
import { occlusionFromPick } from "../../src/core/streamedMember";
import { packMeshPages } from "../../src/tiles3d/meshPageData";
import { pickSubmittedTriangles } from "../../src/tiles3d/meshPicking";
import { createMeshPageLayer } from "../../src/tiles3d/webgpu/meshPageLayer";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode");
if (
  mode !== "MASK" &&
  mode !== "OPAQUE" &&
  mode !== "BLEND" &&
  mode !== "UNLIT" &&
  mode !== "VERTEX_MASK"
) {
  throw new Error(`unsupported alpha mode ${mode}`);
}

const container = document.querySelector("#view");
const host = createSceneHost({ container, translucency: "source-over" });
const camera = lookAt([0, 0, 3], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: [96, 48],
  verticalFov: 2 * Math.atan(1 / 3),
});
await host.ready();
host.setCamera(camera);
const adapterErrors = [];
const layer = createMeshPageLayer({
  device: host.device,
  renderer: host.renderer,
  resources: host.resources,
  onReady() {
    if (tiles.every(layer.ready)) layer.setTiles(tiles, tiles);
  },
  onError(error) {
    adapterErrors.push(String(error));
  },
});
host.addLayer(layer);
const sampler = {
  magFilter: 9728,
  minFilter: 9728,
  wrapS: 33071,
  wrapT: 33071,
};
const primitive = (
  z,
  color,
  alphaMode,
  texture,
  unlit = false,
  xRange = [-2, 2],
  normalZ = 1,
) => ({
  kind: "mesh",
  positions: new Float32Array([
    xRange[0],
    -1,
    z,
    xRange[1],
    -1,
    z,
    xRange[1],
    1,
    z,
    xRange[0],
    1,
    z,
  ]),
  normals: new Float32Array([
    0,
    0,
    normalZ,
    0,
    0,
    normalZ,
    0,
    0,
    normalZ,
    0,
    0,
    normalZ,
  ]),
  uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
  indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
  material: {
    baseColorFactor: color,
    ...(texture ? { baseColorTexture: texture } : {}),
    raw: {
      version: 1,
      kind: "gltf-material",
      alphaMode,
      alphaCutoff: 0.5,
      doubleSided: false,
      unlit,
      metallicFactor: 0,
      roughnessFactor: 1,
      emissiveFactor: [0, 0, 0],
    },
  },
});
const background = {
  origin: [0, 0, 0],
  primitives: [primitive(-0.2, [0, 0, 1, 1], "OPAQUE", undefined, true)],
  byteEstimate: { geometry: 0, textures: 0 },
};
const texture = {
  kind: "rgba",
  // A nonzero alpha below the authored cutoff catches reliance on vtk's
  // built-in alpha==0 discard instead of glTF MASK semantics.
  rgba: new Uint8Array([255, 0, 0, 64, 255, 0, 0, 255]),
  width: 2,
  height: 1,
  colorSpace: "srgb",
  sampler,
};
const vertexMaskPrimitives = () => {
  const factorAlpha = 0.8;
  const zero = params.get("vertexAlpha") === "zero";
  const opaqueTexture = {
    ...texture,
    rgba: new Uint8Array([255, 0, 0, 255]),
    width: 1,
  };
  return [zero ? 0 : 0.4999 / factorAlpha, zero ? 1 : 0.5001 / factorAlpha].map(
    (alpha, side) => {
      const result = primitive(
        0,
        [1, 1, 1, factorAlpha],
        "MASK",
        opaqueTexture,
        true,
        side === 0 ? [-2, 0] : [0, 2],
      );
      result.colors = new Float32Array(
        Array.from({ length: 4 }, () => [1, 1, 1, alpha]).flat(),
      );
      result.material.raw.alphaCutoff = Number(params.get("cutoff") ?? 0.5);
      return result;
    },
  );
};
const foreground = {
  origin: [0, 0, 0],
  primitives:
    mode === "UNLIT"
      ? [
          primitive(0, [1, 0, 0, 1], "OPAQUE", undefined, true, [-2, 0], -1),
          primitive(0, [1, 0, 0, 1], "OPAQUE", undefined, false, [0, 2], -1),
        ]
      : mode === "VERTEX_MASK"
        ? vertexMaskPrimitives()
        : [primitive(0, [1, 1, 1, 1], mode, texture, true)],
  byteEstimate: {
    geometry: 0,
    textures: mode === "UNLIT" ? 0 : texture.rgba.byteLength,
  },
};
const tiles = [background, foreground].map(({ primitives, origin }, i) =>
  packMeshPages(primitives, origin, {
    id: i === 0 ? "background" : "foreground",
    depth: 0,
  }),
);
layer.setTiles(tiles, []);
do {
  await new Promise(requestAnimationFrame);
  host.render({ timestamp: performance.now(), intervalMs: null });
} while (!adapterErrors.length && layer.drawnTiles().length < tiles.length);
if (mode === "VERTEX_MASK") {
  const samples = [24, 72].map((x) =>
    pickSubmittedTriangles(
      camera,
      x,
      24,
      tiles.map(({ pick }) => pick),
    ),
  );
  document.documentElement.dataset.picks = JSON.stringify(samples);
  document.documentElement.dataset.occlusion = JSON.stringify(
    samples.map(occlusionFromPick),
  );
}
document.documentElement.dataset.adapterErrors = JSON.stringify(adapterErrors);
document.documentElement.dataset.ready = "true";

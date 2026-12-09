import { createProjectedImages } from "../../src/webgpu/projectedImages";
import { createSceneHost } from "../../src/webgpu/sceneHost";
import { lookAt, projectToCssPx } from "../../src/core/sceneCamera";
import { occlusionFromPick } from "../../src/core/streamedMember";
import { packMeshPages } from "../../src/tiles3d/meshPageData";
import { pickSubmittedTriangles } from "../../src/tiles3d/meshPicking";
import { createMeshPageLayer } from "../../src/tiles3d/webgpu/meshPageLayer";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode");
const distance = Number(params.get("distance") ?? 3);
const marker = params.get("marker") === "1";
const footprintScale = distance / 3;
if (
  mode !== "MASK" &&
  mode !== "OPAQUE" &&
  mode !== "BLEND" &&
  mode !== "UNLIT" &&
  mode !== "VERTEX_MASK" &&
  mode !== "APPEARANCE" &&
  mode !== "WARP" &&
  mode !== "PROJECTED"
) {
  throw new Error(`unsupported alpha mode ${mode}`);
}

const container = document.querySelector("#view");
const host = createSceneHost({ container, translucency: "source-over" });
const camera = lookAt([0, 0, distance], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: [96, 48],
  verticalFov: 2 * Math.atan(1 / 3),
  ...(mode === "WARP"
    ? {
        calibration: {
          fx: 72,
          fy: 72,
          cx: 48,
          cy: 24,
          imageSizePx: [96, 48],
          viewportCssPx: [0, 0, 96, 48],
          ndcWarp: [1, 0, 0.4, 0, 1, 0, 0.25, 0, 1],
        },
      }
    : {}),
});
await host.ready();
host.setCamera(camera);
const adapterErrors = [];
const projector = createProjectedImages(
  host.device,
  () => {},
  (error) => adapterErrors.push(String(error)),
);
if (mode === "PROJECTED") {
  host.addLayer(projector.layer);
  const projections =
    params.get("layers") === "4"
      ? [
          [-1.5, "#b1ef32"],
          [-0.5, "#ef32b1"],
          [0.5, "#32b1ef"],
          [1.5, "#b132ef"],
        ].map(([center, color]) => ({ scale: 2, shift: -2 * center, color }))
      : [{ scale: 1, shift: -1, color: "#b1ef32" }];
  for (const { scale, shift, color } of projections) {
    const source = document.createElement("canvas");
    source.width = source.height = 1;
    const paint = source.getContext("2d");
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
    projector.add({
      source,
      worldToClip: [scale, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, shift, 0, 0, 1],
    });
  }
}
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
  halfHeight = 1,
) => ({
  kind: "mesh",
  positions: new Float32Array([
    xRange[0] * footprintScale,
    -halfHeight * footprintScale,
    z,
    xRange[1] * footprintScale,
    -halfHeight * footprintScale,
    z,
    xRange[1] * footprintScale,
    halfHeight * footprintScale,
    z,
    xRange[0] * footprintScale,
    halfHeight * footprintScale,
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
const blue = [0, 0, 1, 1];
const background = {
  origin: [0, 0, 0],
  primitives: [
    marker
      ? primitive(1, blue, "OPAQUE", undefined, true, [-0.2, 0.2], 1, 0.2)
      : primitive(
          mode === "APPEARANCE" ? 0 : -0.2,
          blue,
          "OPAQUE",
          undefined,
          true,
        ),
  ],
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
        : mode === "WARP"
          ? [primitive(0, [1, 0, 0, 1], "OPAQUE", undefined, true, [0, 2])]
          : [
              primitive(
                0,
                params.has("greenFactor") ? [0, 1, 0, 1] : [1, 1, 1, 1],
                mode === "APPEARANCE" || mode === "PROJECTED" ? "OPAQUE" : mode,
                texture,
                true,
              ),
            ],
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
const mountLayer = (wanted, projectedImages) => {
  const member = createMeshPageLayer({
    projectedImages,
    device: host.device,
    renderer: host.renderer,
    resources: host.resources,
    onReady() {
      if (wanted.every(member.ready)) member.setTiles(wanted, wanted);
    },
    onError(error) {
      adapterErrors.push(String(error));
    },
  });
  host.addLayer(member);
  member.setTiles(wanted, []);
  return member;
};
const appearance = mode === "APPEARANCE";
const layer = mountLayer(
  appearance ? tiles.slice(0, 1) : tiles,
  projector.views,
);
const foregroundLayer = appearance ? mountLayer(tiles.slice(1)) : layer;
const render = () =>
  host.render({ timestamp: performance.now(), intervalMs: null });
do {
  await new Promise(requestAnimationFrame);
  render();
} while (
  !adapterErrors.length &&
  (foregroundLayer === layer
    ? layer.drawnTiles().length < tiles.length
    : !layer.drawnTiles().length || !foregroundLayer.drawnTiles().length)
);
if (mode === "APPEARANCE") {
  window.meshAppearance = (appearance, backgroundAppearance) => {
    if (backgroundAppearance) layer.setAppearance(backgroundAppearance);
    foregroundLayer.setAppearance(appearance);
    render();
    return {
      hit: pickSubmittedTriangles(
        camera,
        72,
        24,
        foregroundLayer.drawnTiles().map(({ pick }) => pick),
      ),
      opaque: foregroundLayer.opaqueMeshDepth(camera, 72, 24),
      outsideOpaque: foregroundLayer.opaqueMeshDepth(camera, 96, 24),
    };
  };
}
if (mode === "MASK" || mode === "OPAQUE" || mode === "BLEND") {
  document.documentElement.dataset.opaqueDepth = JSON.stringify(
    [24, 72].map((x) => layer.opaqueMeshDepth(camera, x, 24)),
  );
}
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
if (mode === "WARP") {
  const samplePoint = [0.3, 0, 0];
  const pixel = projectToCssPx(camera, samplePoint);
  document.documentElement.dataset.warp = JSON.stringify({
    pixel,
    pick: pickSubmittedTriangles(
      camera,
      ...pixel,
      layer.drawnTiles().map(({ pick }) => pick),
    ),
  });
}
document.documentElement.dataset.adapterErrors = JSON.stringify(adapterErrors);
document.documentElement.dataset.ready = "true";

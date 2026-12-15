import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "tiled-vtkjs/scene";
import { lookAt, projectToCssPx, type SceneCamera } from "tiled-vtkjs/webgpu";

import type { TilesetMember } from "./pageTypes";

type MeshStyle = Parameters<TilesetMember["setMeshAppearance"]>[0];
type TestProbe = "pick" | "opaqueMeshDepth" | "occlusionDepth";
type TestSample = ReturnType<TilesetMember[TestProbe]>;

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode");
const distance = Number(params.get("distance") ?? 3);
const marker = params.get("marker") === "1";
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

const parentElement = document.querySelector<HTMLElement>("#view")!;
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
const adapterFailures: string[] = [];
const viewer = createStreamingScene({
  container: parentElement,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  initialCamera: camera,
  assets: decodeAssets({ base: new URL("/library/", location.href) }),
  onError(error) {
    adapterFailures.push(String(error));
  },
});
if (mode === "PROJECTED") {
  const projections =
    params.get("layers") === "4"
      ? (
          [
            [-1.5, "#b1ef32"],
            [-0.5, "#ef32b1"],
            [0.5, "#32b1ef"],
            [1.5, "#b132ef"],
          ] as const
        ).map(([midpoint, color]) => ({
          scale: 2,
          shift: -2 * midpoint,
          color,
        }))
      : [{ scale: 1, shift: -1, color: "#b1ef32" }];
  for (const { scale, shift, color } of projections) {
    const source = document.createElement("canvas");
    source.width = source.height = 1;
    const paintSpec = source.getContext("2d")!;
    paintSpec.fillStyle = color;
    paintSpec.fillRect(0, 0, 1, 1);
    viewer.addProjectedImage({
      source,
      worldToClip: [scale, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, shift, 0, 0, 1],
    });
  }
}
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const mountMesh = (name: string) =>
  viewer.add(
    tileset3d({
      url: "/mesh-alpha/" + name + ".json",
      tilesetToScene: identity,
      projectedImages: mode === "PROJECTED",
    }),
    name,
  ).ready;
const [background, foreground] = await Promise.all([
  mountMesh("background"),
  mountMesh("foreground"),
]);
const waitForFrame = (accept: (view: SceneCamera) => boolean = () => true) =>
  new Promise<SceneCamera>((fulfill) => {
    const stop = viewer.onFrame((view) => {
      if (!adapterFailures.length && !accept(view)) return;
      stop();
      fulfill(view);
    });
    viewer.invalidate();
  });
const closest = (queries: TestSample[]) =>
  queries.reduce(
    (best: TestSample, sample: TestSample) =>
      sample?.status === "hit" &&
      (best?.status !== "hit" || sample.rayDepth < best.rayDepth)
        ? sample
        : best,
    queries[0],
  );
const combined = (
  method: TestProbe,
  sceneView: SceneCamera,
  x: number,
  y: number,
) =>
  closest([
    background[method](sceneView, x, y),
    foreground[method](sceneView, x, y),
  ]);

const backgroundX = marker ? 48 : mode === "WARP" ? 55 : 24;
const foregroundX = mode === "WARP" ? 78 : 72;
const view = await waitForFrame(
  (view) =>
    background.pick(view, backgroundX, 24)?.status === "hit" &&
    foreground.pick(view, foregroundX, 24)?.status === "hit",
);
const paint = await viewer.host.readColorPixels();
const offset = (24 * paint.width + backgroundX) * 4;
if (
  !adapterFailures.length &&
  !paint.data.subarray(offset, offset + 3).some((channel) => channel > 0)
) {
  adapterFailures.push("Neither mesh painted the submitted witness pixel");
}

if (mode === "APPEARANCE") {
  const meshStyle = async (
    appearance: MeshStyle,
    backgroundAppearance?: MeshStyle,
  ) => {
    if (backgroundAppearance)
      background.setMeshAppearance(backgroundAppearance);
    foreground.setMeshAppearance(appearance);
    const updated = await waitForFrame();
    return {
      hit: foreground.pick(updated, 72, 24),
      opaque: foreground.opaqueMeshDepth(updated, 72, 24),
      outsideOpaque: foreground.opaqueMeshDepth(updated, 96, 24),
    };
  };
  Object.assign(window, { meshAppearance: meshStyle });
}
if (mode === "MASK" || mode === "OPAQUE" || mode === "BLEND") {
  document.documentElement.dataset.opaqueDepth = JSON.stringify(
    [24, 72].map((x) => combined("opaqueMeshDepth", view, x, 24)),
  );
}
if (mode === "VERTEX_MASK") {
  document.documentElement.dataset.picks = JSON.stringify(
    [24, 72].map((x) => combined("pick", view, x, 24)),
  );
  document.documentElement.dataset.occlusion = JSON.stringify(
    [24, 72].map((x) => combined("occlusionDepth", view, x, 24)),
  );
}
if (mode === "WARP") {
  const pixel = projectToCssPx(view, [0.3, 0, 0]);
  if (!pixel) throw new Error("Warp marker outside viewport");
  document.documentElement.dataset.warp = JSON.stringify({
    pixel,
    pick: combined("pick", view, ...pixel),
  });
}
document.documentElement.dataset.adapterErrors =
  JSON.stringify(adapterFailures);
document.documentElement.dataset.ready = "true";

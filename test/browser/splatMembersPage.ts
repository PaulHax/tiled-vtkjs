import type { SplatQuality } from "../../src/tiles3d/webgpu/splatPageLayer";
import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt, projectToCssPx } from "../../src/webgpu/index";

const output = document.querySelector("output")!;
const run = async () => {
  const camera = lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
  });
  const { quality } = window as Window & { readonly quality?: SplatQuality };
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: camera,
    splatQuality: quality,
    background: [0, 0, 0],
    assets: {
      ...decodeAssets(),
      tilesetWorker: "/decoder/tiles3dDecodeWorker.classic.js",
    },
    onError: (error) => {
      output.value = String(error);
      output.dataset.ready = "true";
    },
  });
  const reversed = new URLSearchParams(location.search).has("reverse");
  const tilesetToScene = [
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  ] as const;
  const handles = (reversed ? ["b", "a"] : ["a", "b"]).map((name) =>
    viewer.add(
      tileset3d({
        url: location.origin + "/overlap/" + name + "/tileset.json",
        tilesetToScene,
      }),
    ),
  );
  const members = await Promise.all(handles.map(({ ready }) => ready));
  await new Promise<void>((resolve) => {
    const off = viewer.onFrame(() => {
      if (!members.every((member) => member.stats().renderer.drawnSplats > 0))
        return;
      off();
      resolve();
    });
    viewer.invalidate();
  });
  const { data, height, width } = await viewer.host.readColorPixels();
  const center = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
  const [x, y] = projectToCssPx(camera, [0.9, 0, 0])!;
  const faint =
    4 *
    (Math.floor((y * height) / 128) * width + Math.floor((x * width) / 128));
  output.value = JSON.stringify({
    center: Array.from(data.subarray(center, center + 3)),
    faint: Array.from(data.subarray(faint, faint + 3)),
  });
  output.dataset.ready = "true";
};

void run().catch((error) => {
  output.value = String(error);
  output.dataset.ready = "true";
});

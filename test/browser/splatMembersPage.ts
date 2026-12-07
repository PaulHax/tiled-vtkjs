import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";

const output = document.querySelector("output")!;
const run = async () => {
  const camera = lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
  });
  const scene = await createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: camera,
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
    scene.add(
      tileset3d({ url: location.origin + "/overlap/" + name, tilesetToScene }),
    ),
  );
  const members = await Promise.all(handles.map(({ ready }) => ready));
  await new Promise<void>((resolve) => {
    const off = scene.onFrame(() => {
      if (!members.every((member) => member.stats().renderer.drawnSplats > 0))
        return;
      off();
      resolve();
    });
    scene.invalidate();
  });
  const { data, height, width } = await scene.host.readColorPixels();
  const i = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
  output.value = JSON.stringify(Array.from(data.subarray(i, i + 3)));
  output.dataset.ready = "true";
};

void run().catch((error) => {
  output.value = String(error);
  output.dataset.ready = "true";
});

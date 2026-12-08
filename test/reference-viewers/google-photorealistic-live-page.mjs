import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createGooglePhotorealisticSession,
  createStreamingScene,
  googlePhotorealisticTiles,
  sceneFrameAt,
} from "tiled-vtkjs/scene";
import { lookAt } from "tiled-vtkjs/webgpu";

window.openGoogleLiveView = async (apiKey) => {
  const session = createGooglePhotorealisticSession();
  window.addEventListener("pagehide", () => session.dispose(), { once: true });
  const scene = await createStreamingScene({
    container: document.querySelector("main"),
    frame: sceneFrameAt({ lon: -122.3997, lat: 37.7947, height: 0 }),
    initialCamera: lookAt([0, -650, 450], [0, 0, 40], [0, 0, 1], {
      viewportCssPx: [640, 480],
    }),
    assets: decodeAssets({ base: new URL("/dist/", location.href) }),
  });
  const info = scene.host.adapterInfo();
  if (!info || info.isFallbackAdapter)
    throw new Error("Hardware WebGPU required");
  window.addEventListener("pagehide", () => scene.dispose(), { once: true });
  const handle = scene.add(
    googlePhotorealisticTiles({
      apiKey,
      session,
      maximumScreenSpaceErrorPx: 24,
    }),
  );
  const member = await handle.ready;
  window.googleLiveViewReady = () =>
    (member.stats().tileset?.renderer.drawnTiles ?? 0) > 0 &&
    scene.attributions().some(({ provider }) => provider === "google-maps");
};

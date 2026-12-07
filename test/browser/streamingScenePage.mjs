import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  xyzImagery,
} from "tiled-vtkjs/scene";

const canvas = document.querySelector("canvas");
try {
  const scene = await createStreamingScene({
    canvas,
    memory: { cacheBytes: 128 * 1024 },
    frame: sceneFrameAt({ lon: 5, lat: 45, height: 0 }),
  });
  const status = document.querySelector("output");
  scene.onAttributionsChanged((values) => {
    status.value = values.map(({ text }) => text).join(", ");
  });
  const surface = scene.add(
    globe({
      imagery: [
        xyzImagery({
          url: "/imagery/{z}/{x}/{y}.png",
          maxZoom: 0,
          tileSize: 1,
          attribution: { text: "Fixture imagery" },
        }),
      ],
    }),
  );
  document
    .querySelector("button")
    .addEventListener("click", () => surface.setVisible(false));
  document.body.dataset.ready =
    canvas === document.querySelector("canvas") ? "true" : "false";
} catch (error) {
  document.body.dataset.error = String(error);
}

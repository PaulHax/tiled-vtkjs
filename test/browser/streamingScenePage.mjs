import {
  geodeticFromDegrees,
  geodeticToScene,
  lookAt,
} from "tiled-vtkjs/webgpu";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  xyzImagery,
} from "tiled-vtkjs/scene";

const canvas = document.querySelector("canvas");
try {
  const region = new URL(location.href).searchParams.has("region");
  const frame = sceneFrameAt({ lon: 5, lat: 45, height: 0 });
  const scene = await createStreamingScene({
    canvas,
    memory: { cacheBytes: 128 * 1024 },
    frame,
  });
  const status = document.querySelector("output");
  scene.onAttributionsChanged((values) => {
    status.value = values.map(({ text }) => text).join(", ");
  });
  const surface = scene.add(
    globe({
      ...(region
        ? {
            terrain: terrainRgb({
              url: "/terrain/{z}/{x}/{y}.png",
              tileSize: 1,
              encoding: "terrarium",
              maxZoom: 4,
              coverage: {
                west: 0,
                south: -Math.PI / 2,
                east: Math.PI,
                north: Math.PI / 2,
              },
            }),
          }
        : {}),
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
  const pointAtWest = geodeticToScene(frame, geodeticFromDegrees(-90, 45, 0));
  document.querySelector("[data-west]").onclick = () => {
    const point = (height) =>
      geodeticToScene(frame, geodeticFromDegrees(-90, 45, height));
    scene.navigation.setCamera(
      lookAt(point(100_000), point(0), [0, 1, 0], {
        viewportCssPx: [128, 128],
      }),
    );
  };
  if (region) {
    const { layer } = await surface.ready;
    scene.onFrame(() => {
      const picked = layer.pick(64, 64);
      const point = picked?.drawnPoint;
      if (!point) return;
      const height = Math.hypot(
        ...point.map((value, i) => value - pointAtWest[i]),
      );
      if (height < 20_000) document.body.dataset.west = "true";
    });
  }
  document.body.dataset.ready =
    canvas === document.querySelector("canvas") ? "true" : "false";
} catch (error) {
  document.body.dataset.error = String(error);
}

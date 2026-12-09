import { geodeticToScene, lookAt, sceneToGeodetic } from "tiled-vtkjs/webgpu";
import { terrainRgb, tileset3d } from "tiled-vtkjs/scene";

const x = -25;
const center = [64, 64];
const viewport = { viewportCssPx: [128, 128] };
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export const footprintTerrain = (frame) =>
  terrainRgb({
    url: "/terrain/{z}/{x}/{y}.png",
    tileSize: 1,
    encoding: "terrarium",
    maxZoom: 20,
    minimumHeight: 0,
    maximumHeight: 5,
    finestError: 0.025,
    segments: 32,
    coverage: {
      west: (4.995 * Math.PI) / 180,
      south: (44.995 * Math.PI) / 180,
      east: (5.005 * Math.PI) / 180,
      north: (45.005 * Math.PI) / 180,
    },
    sampleOverlay(longitude, latitude) {
      const [east, north] = geodeticToScene(frame, {
        longitude,
        latitude,
        height: 0,
      });
      const bump = (distance, flat, edge) =>
        Math.max(0, Math.min(1, (edge - distance) / (edge - flat)));
      const site = bump(Math.hypot(east - x, north), 9, 14);
      const ridge =
        bump(Math.abs(north + 35), 7, 11) * bump(Math.abs(east - x), 14, 19);
      return { height: 5 * Math.max(site, ridge), weight: 1 };
    },
  });

export const mountFootprintFixture = async (
  scene,
  surface,
  frame,
  canvas,
  kind,
) => {
  const { layer } = await surface.ready;
  const splat = kind === "splat";
  const target = [x, 0, splat ? 4 : -12];
  const overhead = lookAt([x, 0, 40], target, [0, 1, 0], viewport);
  const grazing = lookAt(
    [x, -100, splat ? 6.75 : 33],
    target,
    [0, 0, 1],
    viewport,
  );
  let replacement;
  let member;

  const afterFrame = (accept) =>
    new Promise((resolve) => {
      const stop = scene.onFrame((view) => {
        if (!accept(view)) return;
        stop();
        resolve(view);
      });
      scene.invalidate();
    });
  const sameEye = (view, camera) =>
    view.eye.every((value, axis) => value === camera.eye[axis]);
  const setStage = (stage) => {
    document.body.dataset.footprint = stage;
  };
  const reportGround = () => {
    document.querySelector("[data-ground-result]").textContent = JSON.stringify(
      {
        inside: layer.pick(...center)?.drawnPoint[2],
        outside: layer.pick(116, 64)?.drawnPoint[2],
        perimeter: layer.pick(79, 49)?.drawnPoint[2],
      },
    );
  };
  canvas.addEventListener("click", reportGround);
  const move = async (camera, groundBand) => {
    scene.navigation.setCamera(camera);
    await afterFrame((view) => {
      if (!sameEye(view, camera)) return false;
      const point = layer.pick(...center)?.drawnPoint;
      return point && point[2] > 4.5 && groundBand(point[1]);
    });
  };
  const remove = () => {
    replacement?.release();
    replacement = undefined;
    member = undefined;
  };
  const show = async (camera, replacesTerrain) => {
    replacement = scene.add(
      tileset3d({
        url: "/replacement/tileset.json",
        tilesetToScene: identity,
        replacesTerrain,
      }),
    );
    member = await replacement.ready;
    await afterFrame(
      (view) =>
        sameEye(view, camera) && member.pick(view, ...center)?.status === "hit",
    );
  };
  const handle = (selector, action) => {
    document.querySelector(selector).onclick = () => {
      void action().catch((error) => {
        document.body.dataset.error = String(error);
      });
    };
  };

  handle("[data-project]", async () => {
    await show(overhead, false);
    setStage("plain-overhead");
  });
  handle("[data-update]", async () => {
    remove();
    await show(overhead, true);
    setStage("covered-overhead");
  });
  handle("[data-west]", async () => {
    remove();
    await move(grazing, (north) => north > -48 && north < -27);
    setStage("plain-grazing");
  });
  handle("[data-graze]", async () => {
    await show(grazing, true);
    setStage("covered-grazing");
  });
  handle("[data-wheel]", async () => {
    remove();
    await move(overhead, (north) => Math.abs(north) < 2);
    await show(overhead, true);
    setStage("wheel-ready");
  });
  handle("[data-measure-wheel]", async () => {
    const view = await afterFrame(
      (view) => !sameEye(view, overhead) && !scene.navigation.animating(),
    );
    const hit = member.pick(view, ...center);
    document.body.dataset.wheelResult = JSON.stringify({
      height: sceneToGeodetic(frame, view.eye).height,
      hit: hit?.status === "hit" ? hit.scenePoint : undefined,
    });
    setStage("wheeled");
  });
  handle("[data-release]", async () => {
    remove();
    await move(overhead, (north) => Math.abs(north) < 2);
    setStage("restored");
  });
  await move(overhead, (north) => Math.abs(north) < 2);
};

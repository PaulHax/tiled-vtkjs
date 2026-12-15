import {
  geodeticToScene,
  lookAt,
  sceneToGeodetic,
  type SceneCamera,
  type SceneFrame,
  type Vec3,
} from "tiled-vtkjs/webgpu";
import {
  globe,
  terrainRgb,
  tileset3d,
  type StreamingScene,
  type StreamingSceneMember,
} from "tiled-vtkjs/scene";

import type { MemberOf, TilesetMember } from "./pageTypes";

type Surface = StreamingSceneMember<MemberOf<ReturnType<typeof globe>>>;

const x = -25;
const midpoint = [64, 64] as const;
const viewRect = { viewportCssPx: [128, 128] as const };
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export const footprintTerrain = (frameState: SceneFrame) =>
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
      const [east, north] = geodeticToScene(frameState, {
        longitude,
        latitude,
        height: 0,
      });
      const bump = (separation: number, flat: number, edge: number) =>
        Math.max(0, Math.min(1, (edge - separation) / (edge - flat)));
      const site = bump(Math.hypot(east - x, north), 9, 14);
      const ridge =
        bump(Math.abs(north + 35), 7, 11) * bump(Math.abs(east - x), 14, 19);
      return { height: 5 * Math.max(site, ridge), weight: 1 };
    },
  });

export const mountFootprintFixture = async (
  viewer: StreamingScene,
  surface: Surface,
  frameState: SceneFrame,
  renderCanvas: HTMLCanvasElement,
  category: "mesh" | "splat",
) => {
  const { layer } = await surface.ready;
  const splat = category === "splat";
  const destination: Vec3 = [x, 0, splat ? 4 : -12];
  const overhead = lookAt([x, 0, 40], destination, [0, 1, 0], viewRect);
  const grazing = lookAt(
    [x, -100, splat ? 6.75 : 33],
    destination,
    [0, 0, 1],
    viewRect,
  );
  let substitute: StreamingSceneMember<TilesetMember> | undefined;
  let layerMember: TilesetMember | undefined;

  const afterFrame = (
    accept: (sceneView: SceneCamera) => boolean | undefined,
  ) =>
    new Promise<SceneCamera>((fulfill) => {
      const stop = viewer.onFrame((view) => {
        if (!accept(view)) return;
        stop();
        fulfill(view);
      });
      viewer.invalidate();
    });
  const sameEye = (sceneView: SceneCamera, viewCamera: SceneCamera) =>
    sceneView.eye.every((value, axis) => value === viewCamera.eye[axis]);
  const changeStage = (stage: string) => {
    document.body.dataset.footprint = stage;
  };
  const reportGround = () => {
    document.querySelector("[data-ground-result]")!.textContent =
      JSON.stringify({
        inside: layer.pick(...midpoint)?.drawnPoint[2],
        outside: layer.pick(116, 64)?.drawnPoint[2],
        perimeter: layer.pick(79, 49)?.drawnPoint[2],
      });
  };
  renderCanvas.addEventListener("click", reportGround);
  const move = async (
    viewCamera: SceneCamera,
    groundBand: (northward: number) => boolean,
  ) => {
    viewer.navigation.setCamera(viewCamera);
    await afterFrame((view) => {
      if (!sameEye(view, viewCamera)) return false;
      const point = layer.pick(...midpoint)?.drawnPoint;
      return point && point[2] > 4.5 && groundBand(point[1]);
    });
  };
  const remove = () => {
    substitute?.release();
    substitute = undefined;
    layerMember = undefined;
  };
  const show = async (viewCamera: SceneCamera, replacesTerrain: boolean) => {
    substitute = viewer.add(
      tileset3d({
        url: "/replacement/tileset.json",
        tilesetToScene: identity,
        replacesTerrain,
      }),
    );
    const visibleFrame = await substitute.ready;
    layerMember = visibleFrame;
    await afterFrame(
      (view) =>
        sameEye(view, viewCamera) &&
        visibleFrame.pick(view, ...midpoint)?.status === "hit",
    );
  };
  const resource = (selector: string, action: () => Promise<void>) => {
    document.querySelector<HTMLElement>(selector)!.onclick = () => {
      void action().catch((error) => {
        document.body.dataset.error = String(error);
      });
    };
  };

  resource("[data-project]", async () => {
    await show(overhead, false);
    changeStage("plain-overhead");
  });
  resource("[data-update]", async () => {
    remove();
    await show(overhead, true);
    changeStage("covered-overhead");
  });
  resource("[data-west]", async () => {
    remove();
    await move(grazing, (north) => north > -48 && north < -27);
    changeStage("plain-grazing");
  });
  resource("[data-graze]", async () => {
    await show(grazing, true);
    changeStage("covered-grazing");
  });
  resource("[data-wheel]", async () => {
    remove();
    await move(overhead, (north) => Math.abs(north) < 2);
    await show(overhead, true);
    changeStage("wheel-ready");
  });
  resource("[data-measure-wheel]", async () => {
    const view = await afterFrame(
      (view) => !sameEye(view, overhead) && !viewer.navigation.animating(),
    );
    if (!layerMember) throw new Error("No replacement tileset mounted");
    const hit = layerMember.pick(view, ...midpoint);
    document.body.dataset.wheelResult = JSON.stringify({
      height: sceneToGeodetic(frameState, view.eye).height,
      hit: hit?.status === "hit" ? hit.scenePoint : undefined,
    });
    changeStage("wheeled");
  });
  resource("[data-release]", async () => {
    remove();
    await move(overhead, (north) => Math.abs(north) < 2);
    changeStage("restored");
  });
  await move(overhead, (north) => Math.abs(north) < 2);
};

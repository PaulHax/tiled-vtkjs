import { decodeAssets } from "tiled-vtkjs/assets";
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
  tileset3d,
  xyzImagery,
} from "tiled-vtkjs/scene";

import {
  footprintTerrain,
  mountFootprintFixture,
} from "./streamingTerrainCoveragePage.mjs";

const canvas = document.querySelector("canvas");
try {
  const params = new URL(location.href).searchParams;
  const region = params.has("region");
  const backdropGround = params.has("backdropGround");
  const groundDepth = backdropGround || params.has("defaultGround");
  const grazingGround = params.has("grazingGround");
  const coverageOpacity = params.has("coverageOpacity");
  const textureBudget =
    params.has("textureBudget16") || params.has("textureBudgetNative");
  const footprint = params.has("footprintMesh")
    ? "mesh"
    : params.has("footprintSplat")
      ? "splat"
      : undefined;
  const frame = sceneFrameAt({ lon: 5, lat: 45, height: 0 });
  const closeFrame = params.has("closedProjectionFrame");
  const emptyCanvas = params.has("zeroSizeProjection");
  const budgetNotice = document.createElement("output");
  budgetNotice.dataset.role = "texture-notice";
  if (closeFrame || emptyCanvas) budgetNotice.setAttribute("role", "alert");
  if (textureBudget || closeFrame || emptyCanvas)
    document.body.append(budgetNotice);
  const scene = await createStreamingScene({
    onError:
      textureBudget || closeFrame || emptyCanvas
        ? (error) => {
            budgetNotice.textContent = String(error);
          }
        : undefined,
    canvas,
    initialCamera: grazingGround
      ? lookAt([0, 0, 10], [20_000, 0, 0], [0, 0, 1], {
          viewportCssPx: [128, 128],
          verticalFov: 0.000128,
        })
      : undefined,
    assets: decodeAssets({ base: new URL("/library/", location.href) }),
    memory: {
      cacheBytes: footprint
        ? 32 * 1024 * 1024
        : params.has("coverage") ||
            coverageOpacity ||
            textureBudget ||
            groundDepth ||
            grazingGround
          ? 4 * 1024 * 1024
          : 128 * 1024,
    },
    frame,
  });
  const status = document.querySelector("output");
  scene.onAttributionsChanged((values) => {
    status.value = values.map(({ text }) => text).join(", ");
  });
  const surface = scene.add(
    globe({
      ...(backdropGround || grazingGround ? { depth: "backdrop" } : {}),
      ...(grazingGround
        ? {
            geometry: {
              height(longitude, latitude) {
                const location = { longitude, latitude, height: 0 };
                const [east, north, seaLevel] = geodeticToScene(
                  frame,
                  location,
                );
                if (Math.hypot(east, north) > 25_000) return 0;
                const unit = geodeticToScene(frame, { ...location, height: 1 });
                return -seaLevel / (unit[2] - seaLevel);
              },
            },
          }
        : {}),
      ...(footprint
        ? { terrain: footprintTerrain(frame) }
        : region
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
        ...(textureBudget
          ? ["Second imagery", "Third imagery"].map((text, index) =>
              xyzImagery({
                url: "/imagery/extra-" + index + "/{z}/{x}/{y}.png",
                maxZoom: 0,
                tileSize: 1,
                attribution: { text },
              }),
            )
          : []),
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
  let projection;
  let generation = 0;
  const projectorCamera = (north) =>
    lookAt([0, north, 120], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: [128, 128],
    });
  const projectionPixels = (color) => {
    const source = document.createElement("canvas");
    source.width = source.height = 2;
    const paint = source.getContext("2d");
    paint.fillStyle = color;
    paint.fillRect(0, 0, 2, 2);
    return source;
  };
  const project = (source, moveCamera = false) => {
    const next = {
      source,
      worldToClip: [0.025, 0, 0, 0, 0, 0.025, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    };
    if (projection) projection.update(next);
    else projection = scene.addProjectedImage(next);
    if (moveCamera) scene.navigation.setCamera(projectorCamera(30));
    generation++;
    scene.invalidate();
  };
  scene.onFrame(() => {
    document.body.dataset.projection = String(generation);
  });
  if (params.has("projection") || closeFrame || emptyCanvas) {
    scene.navigation.setCamera(projectorCamera(0));
    document.querySelector("[data-project]").onclick = () =>
      project(projectionPixels("#ef2f32"));
    document.querySelector("[data-update]").onclick = () => {
      if (closeFrame) {
        const frame = new VideoFrame(projectionPixels("#0d4de5"), {
          timestamp: 0,
        });
        try {
          project(frame);
        } finally {
          frame.close();
        }
      } else if (emptyCanvas) {
        const source = document.createElement("canvas");
        source.width = 0;
        project(source);
      } else {
        project(projectionPixels("#0d4de5"), true);
      }
    };
    document.querySelector("[data-release]").onclick = () => {
      projection.release();
      generation++;
    };
  }
  if (new URL(location.href).searchParams.has("coverage")) {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const at = (x) =>
      lookAt([x, 0, 80], [x, 0, 0], [0, 1, 0], { viewportCssPx: [128, 128] });
    scene.navigation.setCamera(at(0));
    let replacement;
    const show = (name, replacesTerrain, center = 0) => {
      replacement?.release();
      scene.navigation.setCamera(at(center));
      replacement = scene.add(
        tileset3d({
          url: "/replacement/tileset.json",
          tilesetToScene: identity,
          replacesTerrain,
        }),
      );
      const handle = replacement;
      void handle.ready.then((member) => {
        const stop = scene.onFrame((view) => {
          if (handle !== replacement) {
            stop();
            return;
          }
          if (member.pick(view, center ? 15 : 34, 64)?.status !== "hit") return;
          document.body.dataset.replacement = name;
          stop();
        });
      });
    };
    document.querySelector("[data-project]").onclick = () =>
      show("plain", false);
    document.querySelector("[data-update]").onclick = () =>
      show("covered", true);
    document.querySelector("[data-west]").onclick = () =>
      show("panned", true, 16);
    document.querySelector("[data-release]").onclick = () => {
      replacement?.release();
      replacement = undefined;
      const stop = scene.onFrame(() => {
        stop();
        document.body.dataset.replacement = "removed";
      });
    };
  }
  if (textureBudget) {
    scene.navigation.setCamera(
      lookAt([0, 0, 80], [0, 0, 0], [0, 1, 0], {
        viewportCssPx: [128, 128],
      }),
    );
    document.querySelector("[data-project]").onclick = () => {
      const strips = [
        [-30, "#ec3642"],
        [-10, "#f2be29"],
        [10, "#3a8be8"],
        [30, "#b13cc8"],
      ];
      const scale = 1 / 6;
      strips.forEach(([east, color], order) => {
        scene.addProjectedImage({
          source: projectionPixels(color),
          worldToClip: [
            scale,
            0,
            0,
            0,
            0,
            scale,
            0,
            0,
            0,
            0,
            0,
            0,
            -east * scale,
            -14 * scale,
            0,
            1,
          ],
          order,
        });
      });
      const replacement = scene.add(
        tileset3d({
          url: "/replacement/tileset.json",
          tilesetToScene: [
            0.2, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0.2, 0, 5, -24, 0, 1,
          ],
          replacesTerrain: true,
        }),
      );
      void replacement.ready
        .then((member) => {
          const stop = scene.onFrame((view) => {
            if (member.pick(view, 64, 96)?.status !== "hit") return;
            stop();
            document.body.dataset.textureBudget = "painted";
          });
          scene.invalidate();
        })
        .catch((error) => {
          document.body.dataset.error = String(error);
        });
    };
  }
  if (coverageOpacity) {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    scene.navigation.setCamera(
      lookAt([0, 0, 80], [0, 0, 0], [0, 1, 0], {
        viewportCssPx: [128, 128],
      }),
    );
    let handle;
    let member;
    const afterFrame = (stage) =>
      new Promise((resolve) => {
        const stop = scene.onFrame((view) => {
          if (member && member.pick(view, 64, 64)?.status !== "hit") return;
          stop();
          document.body.dataset.coverageOpacity = stage;
          resolve();
        });
        scene.invalidate();
      });
    const show = async (replacesTerrain, stage) => {
      handle?.release();
      handle = scene.add(
        tileset3d({
          url: "/replacement/tileset.json",
          tilesetToScene: identity,
          replacesTerrain,
        }),
      );
      member = await handle.ready;
      await afterFrame(stage);
    };
    const action = (selector, run) => {
      document.querySelector(selector).onclick = () => {
        void run().catch((error) => {
          document.body.dataset.error = String(error);
        });
      };
    };
    action("[data-project]", () => show(false, "plain"));
    action("[data-update]", () => show(true, "covered"));
    action("[data-half-opacity]", () => {
      member.setMeshAppearance({ opacity: 0.5 });
      return afterFrame("half");
    });
    action("[data-full-opacity]", () => {
      member.setMeshAppearance({ opacity: 1 });
      return afterFrame("opaque-again");
    });
    action("[data-release]", () => {
      handle.release();
      member = undefined;
      return afterFrame("released");
    });
  }
  if (groundDepth) {
    scene.navigation.setCamera(
      lookAt([0, 0, 80], [0, 0, -2], [0, 1, 0], { viewportCssPx: [128, 128] }),
    );
    const mesh = await scene.add(
      tileset3d({
        url: "/replacement/tileset.json",
        // The fixture mesh is centered at [-25, 0, -12].
        tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 25, 0, 10, 1],
      }),
    ).ready;
    await new Promise((resolve) => {
      const unsubscribe = scene.onFrame((camera) => {
        if (mesh.pick(camera, 64, 64)?.status !== "hit") return;
        unsubscribe();
        resolve();
      });
      scene.invalidate();
    });
  }
  if (footprint)
    await mountFootprintFixture(scene, surface, frame, canvas, footprint);
  document.body.dataset.ready =
    canvas === document.querySelector("canvas") ? "true" : "false";
} catch (error) {
  document.body.dataset.error = String(error);
}

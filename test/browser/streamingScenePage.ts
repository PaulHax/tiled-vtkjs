import { sampleTerrainHeight } from "tiled-vtkjs/surface";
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
  type ProjectedImage,
  type ProjectedImageOptions,
  type StreamingSceneMember,
} from "tiled-vtkjs/scene";

import type { TilesetMember } from "./pageTypes";
import {
  footprintTerrain,
  mountFootprintFixture,
} from "./streamingTerrainCoveragePage";

const renderCanvas = document.querySelector("canvas")!;
const control = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
try {
  const parameters = new URL(location.href).searchParams;
  const region = parameters.has("region");
  const partial = parameters.has("partialElevation");
  const recover = parameters.has("recoverElevation") || partial;
  const mixedTerrain = terrainRgb({
    url: "/terrain/{z}/{x}/{y}.png",
    tileSize: 2,
    maxZoom: 14,
    encoding: "terrarium",
    loadHeights: async () => ({
      heights: new Float32Array([200, NaN, 200, NaN]),
      fillMissing: true,
    }),
  });
  const closeBackdrop = parameters.has("closeBackdropGround");
  const backdropGround = closeBackdrop || parameters.has("backdropGround");
  const fade = parameters.has("fadedGround");
  const groundDepth = fade || backdropGround || parameters.has("defaultGround");
  const grazingGround = parameters.has("grazingGround");
  const coverageOpacity = parameters.has("coverageOpacity");
  const textureBudget =
    parameters.has("textureBudget16") || parameters.has("textureBudgetNative");
  const footprint = parameters.has("footprintMesh")
    ? "mesh"
    : parameters.has("footprintSplat") || parameters.has("footprintSplatField")
      ? "splat"
      : undefined;
  // Center a tile so the pick interpolates the direct and PNG samples equally.
  const lon = partial ? (8419.5 / 2 ** 14) * 360 - 180 : 5;
  const frame = sceneFrameAt({ lon, lat: 45, height: 0 });
  const closeFrame = parameters.has("closedProjectionFrame");
  const emptyCanvas = parameters.has("zeroSizeProjection");
  const budgetNotice = document.createElement("output");
  budgetNotice.dataset.role = "texture-notice";
  if (closeFrame || emptyCanvas) budgetNotice.setAttribute("role", "alert");
  if (textureBudget || closeFrame || emptyCanvas)
    document.body.append(budgetNotice);
  const viewer = createStreamingScene({
    onError:
      textureBudget || closeFrame || emptyCanvas
        ? (cause: unknown) => {
            budgetNotice.textContent = String(cause);
          }
        : undefined,
    canvas: renderCanvas,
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
        : parameters.has("coverage") ||
            coverageOpacity ||
            textureBudget ||
            groundDepth ||
            recover ||
            grazingGround
          ? 4 * 1024 * 1024
          : 128 * 1024,
    },
    frame,
  });
  const statusElement = document.querySelector("output")!;
  viewer.onAttributionsChanged((values) => {
    statusElement.value = values.map(({ text }) => text).join(", ");
  });
  const surface = viewer.add(
    globe({
      ...(backdropGround || grazingGround ? { depth: "backdrop" } : {}),
      ...(grazingGround
        ? {
            geometry: {
              height(longitude: number, latitude: number) {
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
        : region || recover
          ? {
              terrain: partial
                ? mixedTerrain
                : terrainRgb({
                    url: "/terrain/{z}/{x}/{y}.png",
                    tileSize: 1,
                    encoding: "terrarium",
                    maxZoom: recover ? 14 : 4,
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
    .querySelector("button")!
    .addEventListener("click", () => surface.setVisible(false));
  const pointAtWest = geodeticToScene(frame, geodeticFromDegrees(-90, 45, 0));
  control("[data-west]").onclick = () => {
    const position = (height: number) =>
      geodeticToScene(frame, geodeticFromDegrees(-90, 45, height));
    viewer.navigation.setCamera(
      lookAt(position(100_000), position(0), [0, 1, 0], {
        viewportCssPx: [128, 128],
      }),
    );
  };
  if (recover) {
    const { layer } = await surface.ready;
    if (partial) {
      const location = geodeticFromDegrees(lon, 45, 0);
      const height = await sampleTerrainHeight(
        mixedTerrain,
        location.longitude,
        location.latitude,
        new AbortController().signal,
      );
      document.body.dataset.sampleHeight = String(height);
    }
    viewer.onFrame(() => {
      const point = layer.pick(64, 64)?.drawnPoint;
      if (point && Math.abs(point[2] - (partial ? 150 : 100)) < 1)
        document.body.dataset.recovered = "true";
    });
    viewer.navigation.setCamera(
      lookAt([0, 0, 500], [0, 0, 0], [0, 1, 0], { viewportCssPx: [128, 128] }),
    );
  }
  if (region) {
    const { layer } = await surface.ready;
    viewer.onFrame(() => {
      const picked = layer.pick(64, 64);
      const point = picked?.drawnPoint;
      if (!point) return;
      const height = Math.hypot(
        ...point.map((sample, i) => sample - pointAtWest[i]!),
      );
      if (height < 20_000) document.body.dataset.west = "true";
    });
  }
  let projected: ProjectedImage | undefined;
  let generation = 0;
  const projectorCamera = (northward: number) =>
    lookAt([0, northward, 120], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: [128, 128],
    });
  const projectionPixels = (shade: string) => {
    const source = document.createElement("canvas");
    source.width = source.height = 2;
    const paintSpec = source.getContext("2d")!;
    paintSpec.fillStyle = shade;
    paintSpec.fillRect(0, 0, 2, 2);
    return source;
  };
  const projectPoint = (
    fixtureSource: ProjectedImageOptions["source"],
    moveCamera = false,
  ) => {
    const next = {
      source: fixtureSource,
      worldToClip: [0.025, 0, 0, 0, 0, 0.025, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    };
    if (projected) projected.update(next);
    else projected = viewer.addProjectedImage(next);
    if (moveCamera) viewer.navigation.setCamera(projectorCamera(30));
    generation++;
    viewer.invalidate();
  };
  viewer.onFrame(() => {
    document.body.dataset.projection = String(generation);
  });
  if (parameters.has("projection") || closeFrame || emptyCanvas) {
    viewer.navigation.setCamera(projectorCamera(0));
    control("[data-project]").onclick = () =>
      projectPoint(projectionPixels("#ef2f32"));
    control("[data-update]").onclick = () => {
      if (closeFrame) {
        const frame = new VideoFrame(projectionPixels("#0d4de5"), {
          timestamp: 0,
        });
        try {
          projectPoint(frame);
        } finally {
          frame.close();
        }
      } else if (emptyCanvas) {
        const source = document.createElement("canvas");
        source.width = 0;
        projectPoint(source);
      } else {
        projectPoint(projectionPixels("#0d4de5"), true);
      }
    };
    control("[data-release]").onclick = () => {
      projected!.release();
      generation++;
    };
  }
  if (new URL(location.href).searchParams.has("coverage")) {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const lookup = (pixelX: number) =>
      lookAt([pixelX, 0, 80], [pixelX, 0, 0], [0, 1, 0], {
        viewportCssPx: [128, 128],
      });
    viewer.navigation.setCamera(lookup(0));
    let substitute: StreamingSceneMember<TilesetMember> | undefined;
    const display = (
      fieldName: string,
      replacesTerrain: boolean,
      midpoint = 0,
    ) => {
      substitute?.release();
      viewer.navigation.setCamera(lookup(midpoint));
      const resource = viewer.add(
        tileset3d({
          url: "/replacement/tileset.json",
          tilesetToScene: identity,
          replacesTerrain,
        }),
      );
      substitute = resource;
      void resource.ready.then((member) => {
        const stop = viewer.onFrame((view) => {
          if (resource !== substitute) {
            stop();
            return;
          }
          if (member.pick(view, midpoint ? 15 : 34, 64)?.status !== "hit")
            return;
          document.body.dataset.replacement = fieldName;
          stop();
        });
      });
    };
    control("[data-project]").onclick = () => display("plain", false);
    control("[data-update]").onclick = () => display("covered", true);
    control("[data-west]").onclick = () => display("panned", true, 16);
    control("[data-release]").onclick = () => {
      substitute?.release();
      substitute = undefined;
      const stop = viewer.onFrame(() => {
        stop();
        document.body.dataset.replacement = "removed";
      });
    };
  }
  if (textureBudget) {
    viewer.navigation.setCamera(
      lookAt([0, 0, 80], [0, 0, 0], [0, 1, 0], {
        viewportCssPx: [128, 128],
      }),
    );
    control("[data-project]").onclick = () => {
      const strips = [
        [-30, "#ec3642"],
        [-10, "#f2be29"],
        [10, "#3a8be8"],
        [30, "#b13cc8"],
      ] as const;
      const scale = 1 / 6;
      strips.forEach(([east, color], order) => {
        viewer.addProjectedImage({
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
      const replacement = viewer.add(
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
          const stop = viewer.onFrame((view) => {
            if (member.pick(view, 64, 96)?.status !== "hit") return;
            stop();
            document.body.dataset.textureBudget = "painted";
          });
          viewer.invalidate();
        })
        .catch((error) => {
          document.body.dataset.error = String(error);
        });
    };
  }
  if (coverageOpacity) {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    viewer.navigation.setCamera(
      lookAt([0, 0, 80], [0, 0, 0], [0, 1, 0], {
        viewportCssPx: [128, 128],
      }),
    );
    let resource: StreamingSceneMember<TilesetMember> | undefined;
    let layerMember: TilesetMember | undefined;
    const afterFrame = (stage: string) =>
      new Promise<void>((fulfill) => {
        const stop = viewer.onFrame((view) => {
          if (layerMember && layerMember.pick(view, 64, 64)?.status !== "hit")
            return;
          stop();
          document.body.dataset.coverageOpacity = stage;
          fulfill();
        });
        viewer.invalidate();
      });
    const display = async (replacesTerrain: boolean, stage: string) => {
      resource?.release();
      const nextValue = viewer.add(
        tileset3d({
          url: "/replacement/tileset.json",
          tilesetToScene: identity,
          replacesTerrain,
        }),
      );
      resource = nextValue;
      layerMember = await nextValue.ready;
      await afterFrame(stage);
    };
    const action = (selector: string, execute: () => Promise<void>) => {
      control(selector).onclick = () => {
        void execute().catch((error) => {
          document.body.dataset.error = String(error);
        });
      };
    };
    action("[data-project]", () => display(false, "plain"));
    action("[data-update]", () => display(true, "covered"));
    action("[data-half-opacity]", () => {
      layerMember!.setMeshAppearance({ opacity: 0.5 });
      return afterFrame("half");
    });
    action("[data-full-opacity]", () => {
      layerMember!.setMeshAppearance({ opacity: 1 });
      return afterFrame("opaque-again");
    });
    action("[data-release]", () => {
      resource!.release();
      layerMember = undefined;
      return afterFrame("released");
    });
  }
  if (groundDepth) {
    if (fade) {
      const { layer } = await surface.ready;
      for (const opacity of [0.1, 0.5, 0, 1]) {
        const button = document.createElement("button");
        button.textContent = "Terrain " + opacity;
        button.onclick = () => {
          const stop = viewer.onFrame(() => {
            stop();
            document.body.dataset.opacity = String(opacity);
          });
          layer.setDisplay("occluding", opacity);
          viewer.invalidate();
        };
        document.body.append(button);
      }
    }
    const heightOffset = closeBackdrop ? -18 : 10;
    viewer.navigation.setCamera(
      closeBackdrop
        ? lookAt([0, 0, 0.01], [0, 0, -30], [0, 1, 0], {
            viewportCssPx: [128, 128],
          })
        : lookAt([0, 0, 80], [0, 0, -2], [0, 1, 0], {
            viewportCssPx: [128, 128],
          }),
    );
    const mesh = await viewer.add(
      tileset3d({
        url: "/replacement/tileset.json",
        tilesetToScene: [
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          25,
          0,
          heightOffset,
          1,
        ],
      }),
    ).ready;
    await new Promise<void>((fulfill) => {
      const unsubscribe = viewer.onFrame((camera) => {
        if (mesh.pick(camera, 64, 64)?.status !== "hit") return;
        unsubscribe();
        fulfill();
      });
      viewer.invalidate();
    });
  }
  if (footprint)
    await mountFootprintFixture(
      viewer,
      surface,
      frame,
      renderCanvas,
      footprint,
    );
  document.body.dataset.ready =
    renderCanvas === document.querySelector("canvas") ? "true" : "false";
} catch (error) {
  document.body.dataset.error = String(error);
}

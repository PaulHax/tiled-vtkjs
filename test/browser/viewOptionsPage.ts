import { decodeAssets } from "../../src/assets/index";
import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";

const GRID_SPACING = 0.05;
const plane = (pixelZ: number, xMin: number, xMax: number) => {
  const vertexPositions: number[] = [];
  for (let pixelX = xMin; pixelX <= xMax + 1e-9; pixelX += GRID_SPACING)
    for (let y = -1.5; y <= 1.5 + 1e-9; y += GRID_SPACING)
      vertexPositions.push(pixelX, y, pixelZ);
  return vertexPositions;
};
const vertexPositions = Float32Array.from([
  ...plane(1, -1.5, 0),
  ...plane(-1, -1.5, 1.5),
]);
const numPoints = vertexPositions.length / 3;
const extent = { min: [-1.5, -1.5, -1], max: [1.5, 1.5, 1] } as const;

const query = new URLSearchParams(location.search);
const resultElement = document.querySelector("output")!;
const reportedErrors: string[] = [];

// Rotate about Y from +Z to -Z.
const FINAL_ORBIT = 0.4993 + 7 * 0.0002;
const orbit = (turn: number) => {
  const angle = Math.PI * turn;
  return lookAt(
    [3 * Math.sin(angle), 0, 3 * Math.cos(angle)],
    [0, 0, 0],
    [0, 1, 0],
    {
      viewportCssPx: [128, 128],
      verticalFov: Math.PI / 4,
    },
  );
};

const runFixture = async () => {
  const tileContent = query.get("scene");
  const textured = tileContent === "texture";
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: textured
      ? lookAt([0, 0, 0.4], [0, -20, 0], [0, 0, 1], {
          viewportCssPx: [128, 128],
          verticalFov: Math.PI / 3,
        })
      : tileContent === "splats"
        ? orbit(query.has("end") ? FINAL_ORBIT : 0)
        : tileContent === "harmonics"
          ? orbit(0.5)
          : lookAt([0, 0, 6], [0, 0, 0], [0, 1, 0], {
              viewportCssPx: [128, 128],
              verticalFov: 2 * Math.atan(0.5),
            }),
    background: textured ? [0, 0, 0.5] : [0, 0, 0],
    pipelineCompileMode: query.get("compile") === "sync" ? "sync" : "async",
    assets: {
      ...decodeAssets(),
      tilesetWorker: "/decoder/tiles3dDecodeWorker.classic.js",
    },
    onError: (cause) => reportedErrors.push(String(cause)),
  });
  await viewer.ready();
  viewer.setBudgets({ ...viewer.host.budgets()!, maxPixelRatio: 1 });
  let omittedDraws = false;
  viewer.onFrame((_camera, summary) => {
    omittedDraws ||= summary.pipelinesPending;
  });
  let hasContent = () => true;
  if (tileContent) {
    const tileTree = await viewer.add(
      tileset3d({
        url: location.origin + "/" + tileContent + "/tileset.json",
        tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        splatHarmonicDegree: Number(query.get("degree") ?? 0) as 0 | 1,
      }),
    ).ready;
    hasContent = () => tileTree.stats().renderer.drawnTiles > 0;
  } else {
    await viewer.add(
      copcPointCloud({
        presentation: { mode: "fixed", diameterCssPx: 6 },
        source: {
          metadata: () => ({ pointCount: numPoints, bounds: extent }),
          nodes: async () => [
            {
              key: { level: 0, x: 0, y: 0, z: 0 },
              pointCount: numPoints,
              bounds: extent,
              spacing: GRID_SPACING,
              children: [],
            },
          ],
          loadTile: async () => ({
            origin: [0, 0, 0],
            positions: vertexPositions,
            rgb: new Uint8Array(numPoints * 3).fill(160),
            pointCount: numPoints,
          }),
        },
      }),
    ).ready;
  }

  const stableFrame = (act: () => void) =>
    new Promise<void>((fulfill, fail) => {
      const off = viewer.onFrame((_camera, summary) => {
        queueMicrotask(() =>
          requestAnimationFrame(() => {
            if (
              !reportedErrors.length &&
              (!hasContent() ||
                summary.uploadsPending ||
                viewer.stats().requests.pending ||
                viewer.stats().loop?.running)
            )
              return;
            off();
            if (reportedErrors.length)
              fail(new Error(reportedErrors.join("\n")));
            else fulfill();
          }),
        );
      });
      act();
      viewer.invalidate();
    });

  const pixelData = async () => {
    const { data: testData } = await viewer.host.readColorPixels();
    return Array.from(testData);
  };

  const renderedFrames: Record<string, number[]> = {};
  const redraw = async (fieldName: string) => {
    if (!query.has("redraw")) return;
    renderedFrames[fieldName + "Redrawn"] = await new Promise<number[]>(
      (fulfill, fail) => {
        const off = viewer.onFrame(() => {
          off();
          pixelData().then(fulfill, fail);
        });
        viewer.invalidate();
      },
    );
    await stableFrame(() => {});
    renderedFrames[fieldName + "Resettled"] = await pixelData();
  };

  try {
    await stableFrame(() => {});
    renderedFrames.settled = await pixelData();
    renderedFrames.bytes = [
      viewer.stats().gpuBackingBytes,
      viewer.stats().cacheBytes,
    ];
    await redraw("settled");
    if (tileContent === "splats" && !query.has("end")) {
      const rotations = [
        ...Array.from({ length: 49 }, (_, step) => (step + 1) / 100),
        ...Array.from({ length: 8 }, (_, step) => 0.4993 + step * 0.0002),
      ];
      // Keep the interaction active across slow frames.
      viewer.host.beginInteraction();
      let moving: Promise<number[]> | undefined;
      for (const [itemIndex, turn] of rotations.entries()) {
        await new Promise<void>((fulfill) => {
          const off = viewer.onFrame(() => {
            off();
            if (itemIndex === rotations.length - 1) moving = pixelData();
            fulfill();
          });
          viewer.navigation.setCamera(orbit(turn));
        });
      }
      renderedFrames.moving = await moving!;
      await stableFrame(() => viewer.host.endInteraction());
      renderedFrames.moved = await pixelData();
      await redraw("moved");
    }
    if (query.has("add")) {
      const centers: Promise<number[]>[] = [];
      const off = viewer.onFrame(() => {
        const read = viewer.host.readColorPixels();
        centers.push(
          read.then(({ data: testData, width, height }) => {
            const itemIndex = 4 * ((height / 2) * width + width / 2);
            return Array.from(testData.slice(itemIndex, itemIndex + 3));
          }),
        );
      });
      const visibleFrame = hasContent;
      await stableFrame(() => {
        void viewer
          .add(
            tileset3d({
              url: location.origin + "/" + query.get("add") + "/tileset.json",
              tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1],
              splatHarmonicDegree: 1,
            }),
          )
          .ready.then((added) => {
            hasContent = () =>
              visibleFrame() && added.stats().renderer.drawnTiles > 0;
          });
        hasContent = () => false;
      });
      off();
      renderedFrames.centres = (await Promise.all(centers)).flat();
      renderedFrames.added = await pixelData();
      await redraw("added");
    }
    if (tileContent === "harmonics") {
      const nextValue = new Promise<void>((resolve) => {
        const off = viewer.onFrame(() => {
          off();
          resolve();
        });
      });
      viewer.navigation.setCamera(orbit(1.5));
      await nextValue;
      renderedFrames.jumped = await pixelData();
      await stableFrame(() => {});
      renderedFrames.turned = await pixelData();
      await redraw("turned");
    }
    if (query.has("edl")) {
      await stableFrame(() => viewer.setEyeDomeLighting({}));
      renderedFrames.shaded = await pixelData();
      await stableFrame(() => viewer.setEyeDomeLighting(undefined));
      renderedFrames.unshaded = await pixelData();
      await stableFrame(() => viewer.setEyeDomeLighting({ radius: 2 }));
      const prior = viewer.host.device();
      await stableFrame(() => viewer.host.requestDeviceReset());
      if (viewer.host.device() === prior)
        throw new Error("Expected a new device after reset");
      renderedFrames.recreated = await pixelData();
    }
    resultElement.value = omittedDraws ? "ready, skipped draws" : "ready";
  } catch (cause) {
    resultElement.value = String(cause);
  }
  Object.assign(window, { frames: renderedFrames });
  resultElement.dataset.ready = "true";
};

void runFixture();

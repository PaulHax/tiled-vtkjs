import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
} from "../../src/scene/index";
import {
  createLocalSceneNavigation,
  lookAt,
  projectToCssPx,
  type SceneCamera,
  type Vec3,
} from "../../src/webgpu/index";

const viewport = [128, 128] as const;
const view = (distance: number, devicePixelRatio = 1, orthographic = false) =>
  lookAt([0, 0, distance], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: viewport,
    verticalFov: 2 * Math.atan(0.5),
    devicePixelRatio,
    orthographic: orthographic ? { parallelScale: 1.5, far: 40 } : undefined,
  });

const root = { level: 0, x: 0, y: 0, z: 0 };
const child = { level: 1, x: 1, y: 0, z: 0 };
const rootPoint = [-1.2, 0, 0] as const;
const detailPoint = [1.2, 0, 0] as const;
const rootBounds = { min: [-1.3, -1, -0.1], max: [1.3, 1, 0.1] } as const;
const detailBounds = { min: [0, -1, -0.1], max: [1.3, 1, 0.1] } as const;
const presentation = { mode: "fixed", diameterCssPx: 7 } as const;

const afterPaint = (
  viewer: ReturnType<typeof createStreamingScene>,
  errors: readonly string[],
  act: () => void,
) =>
  new Promise<SceneCamera>((resolve, reject) => {
    const off = viewer.onFrame((camera, report) => {
      queueMicrotask(() =>
        requestAnimationFrame(() => {
          if (
            !errors.length &&
            (report.uploadsPending ||
              viewer.stats().requests.pending ||
              viewer.stats().loop?.running)
          )
            return;
          off();
          if (errors.length) reject(new Error(errors.join("\n")));
          else resolve(camera);
        }),
      );
    });
    act();
    viewer.invalidate();
  });

const run = async () => {
  const output = document.querySelector("output")!;
  const errors: string[] = [];
  const loaded = new Set<string>();
  const held = new URLSearchParams(location.search).has("held");
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: view(20),
    background: [0, 0, 0],
    onError: (error) => errors.push(String(error)),
  });
  const cloud = viewer.add(
    copcPointCloud({
      errorTarget: 5,
      presentation,
      source: {
        metadata: () => ({ pointCount: 2, bounds: rootBounds }),
        nodes: async () => [
          {
            key: root,
            pointCount: 1,
            bounds: rootBounds,
            spacing: 0.25,
            children: [child],
          },
          {
            key: child,
            pointCount: 1,
            bounds: detailBounds,
            spacing: 0.05,
            children: [],
          },
        ],
        async loadTile({ level }) {
          loaded.add(level ? "detail" : "overview");
          return {
            origin: [0, 0, 0],
            positions: new Float32Array(level ? detailPoint : rootPoint),
            rgb: new Uint8Array(level ? [0, 255, 0] : [255, 0, 0]),
            pointCount: 1,
          };
        },
      },
    }),
  );
  const points = await cloud.ready;
  await viewer.ready();
  viewer.setBudgets({ ...viewer.host.budgets()!, maxPixelRatio: 2 });
  const settled = (act: () => void) => afterPaint(viewer, errors, act);
  const sample = async (camera: SceneCamera) => {
    const { data, width, height } = await viewer.host.readColorPixels();
    const colorAndPick = (position: Vec3) => {
      const [x, y] = projectToCssPx(camera, position)!;
      const index =
        4 *
        (Math.floor((y * height) / viewport[1]) * width +
          Math.floor((x * width) / viewport[0]));
      const picked = points.pick(camera, x, y);
      return {
        color: Array.from(data.subarray(index, index + 3)),
        pick: picked?.status,
        distancePx: picked?.status === "hit" ? picked.distancePx : undefined,
      };
    };
    return {
      width,
      root: colorAndPick(rootPoint),
      detail: colorAndPick(detailPoint),
      loaded: [...loaded].sort(),
    };
  };

  const overview = await sample(await settled(() => {}));
  if (held) viewer.host.beginInteraction();
  let near;
  try {
    near = await sample(
      await settled(() => viewer.navigation.setCamera(view(4))),
    );
  } finally {
    if (held) viewer.host.endInteraction();
  }
  const pixelRatio = await sample(
    await settled(() => viewer.navigation.setCamera(view(4, 2))),
  );
  const orthographic = await sample(
    await settled(() => viewer.navigation.setCamera(view(4, 2, true))),
  );
  const hidden = await sample(await settled(() => cloud.setVisible(false)));
  const restored = await sample(await settled(() => cloud.setVisible(true)));
  const previousDevice = viewer.host.device();
  const recreated = await sample(
    await settled(() => viewer.host.requestDeviceReset()),
  );
  if (
    !previousDevice ||
    !viewer.host.device() ||
    viewer.host.device() === previousDevice
  )
    throw new Error("Explicit device reset must replace the GPU device");
  const local = createLocalSceneNavigation();
  const start = view(4);
  const [grabX, grabY] = projectToCssPx(start, rootPoint)!;
  const moved = local.beginPan(start, grabX, grabY)(grabX + 24, grabY - 9);
  const shifted = await settled(() => viewer.navigation.setCamera(moved));
  const panPick = points.pick(shifted, grabX + 24, grabY - 9)?.status;
  output.value = JSON.stringify({
    overview,
    near,
    pixelRatio,
    orthographic,
    hidden,
    restored,
    recreated,
    panPick,
  });
  output.dataset.ready = "true";
};

const measureResidency = async (hidden: number) => {
  const errors: string[] = [];
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: view(4),
    background: [0, 0, 0],
    memory: { cacheBytes: hidden ? 16 * 1024 * 1024 : 150 * 1024 },
    onError: (error) => errors.push(String(error)),
  });
  const count = hidden ? 1 : 4096;
  const make = (color: number[]) => {
    let loads = 0;
    const cloud = viewer.add(
      copcPointCloud({
        presentation,
        source: {
          metadata: () => ({ pointCount: count, bounds: rootBounds }),
          nodes: async () => [
            {
              key: root,
              pointCount: count,
              bounds: rootBounds,
              spacing: 0.1,
              children: [],
            },
          ],
          async loadTile() {
            loads += 1;
            const rgb = new Uint8Array(count * 3);
            for (let i = 0; i < rgb.length; i += 3) rgb.set(color, i);
            return {
              rgb,
              pointCount: count,
              origin: [0, 0, 0],
              positions: new Float32Array(count * 3),
            };
          },
        },
      }),
    );
    return { cloud, loads: () => loads };
  };
  const red = make([255, 0, 0]);
  const green = Array.from({ length: hidden || 1 }, () => make([0, 255, 0]));
  if (!hidden) green[0]!.cloud.setVisible(false);
  await Promise.all([
    red.cloud.ready,
    ...green.map(({ cloud }) => cloud.ready),
  ]);
  const paint = (action: () => void) => afterPaint(viewer, errors, action);
  const color = async () => {
    const { data, height, width } = await viewer.host.readColorPixels();
    const i = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return Array.from(data.subarray(i, i + 3));
  };
  const output = document.querySelector("output")!;
  let result;
  if (hidden) {
    let draws = 0;
    let submitted = 0;
    let baseline = 0;
    const proto = GPURenderPassEncoder.prototype;
    const draw = proto.draw;
    proto.draw = function (...args) {
      draws += 1;
      draw.apply(this, args);
    };
    const off = viewer.onFrame(() => {
      submitted = draws - baseline;
      baseline = draws;
    });
    try {
      await paint(() => {});
      await paint(() => green.forEach(({ cloud }) => cloud.setVisible(false)));
      result = {
        draws: submitted,
        props: viewer.host.renderer.getActors().length,
        warmed: green.reduce((sum, item) => sum + item.loads(), 0),
        pixel: await color(),
      };
    } finally {
      off();
      proto.draw = draw;
    }
  } else {
    await paint(() => {});
    const before = await color();
    await paint(() => {
      red.cloud.setVisible(false);
      green[0]!.cloud.setVisible(true);
    });
    const other = await color();
    await paint(() => {
      green[0]!.cloud.setVisible(false);
      red.cloud.setVisible(true);
    });
    result = {
      before,
      other,
      restored: await color(),
      redLoads: red.loads(),
      cache: viewer.stats().cacheBytes,
    };
  }
  output.value = JSON.stringify(result);
  output.dataset.ready = "true";
};

const measureMemoryCut = async () => {
  const errors: string[] = [];
  const cacheLimit = 150 * 1024;
  const near = view(4);
  const far = view(20);
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: far,
    background: [0, 0, 0],
    memory: { cacheBytes: cacheLimit },
    budgets: { points: 50_000 },
    onError: (error) => errors.push(String(error)),
  });
  await viewer.ready();
  const positions = [rootPoint, [0, 0, 0], detailPoint] as const;
  const colors = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ] as const;
  const keys = [root, child, { level: 2, x: 3, y: 0, z: 0 }];
  const cloud = await viewer.add(
    copcPointCloud({
      errorTarget: 5,
      presentation,
      source: {
        metadata: () => ({ pointCount: keys.length, bounds: rootBounds }),
        nodes: async () =>
          keys.map((key, level) => ({
            key,
            bounds: rootBounds,
            pointCount: 1,
            spacing: 0.25,
            children: keys.slice(level + 1, level + 2),
          })),
        loadTile: async ({ level }) => ({
          origin: [0, 0, 0],
          positions: new Float32Array(positions[level]!),
          rgb: new Uint8Array(colors[level]!),
          pointCount: 1,
        }),
      },
    }),
  ).ready;
  const sample = async (camera: SceneCamera) => {
    const painted = await afterPaint(viewer, errors, () =>
      viewer.navigation.setCamera(camera),
    );
    const { data, height, width } = await viewer.host.readColorPixels();
    const stats = cloud.stats();
    return {
      pixels: positions.map((position) => {
        const [x, y] = projectToCssPx(painted, position)!;
        const i =
          4 *
          (Math.floor((y * height) / viewport[1]) * width +
            Math.floor((x * width) / viewport[0]));
        return Array.from(data.subarray(i, i + 3));
      }),
      cacheBytes: viewer.stats().cacheBytes,
      pointBudget: stats.pointBudget,
      memoryLimited: stats.memoryLimited,
      tiles: stats.renderer.drawnTileIds,
      count: stats.renderer.drawnPoints,
    };
  };
  const farCut = await sample(far);
  const fromFar = await sample(near);
  await sample(view(8));
  const fromMiddle = await sample(near);
  const output = document.querySelector("output")!;
  output.value = JSON.stringify({ farCut, fromFar, fromMiddle });
  output.dataset.ready = "true";
  viewer.dispose();
};

const params = new URLSearchParams(location.search);
const residency = params.get("residency");
const fixture = params.has("memory-cut")
  ? measureMemoryCut()
  : residency === null
    ? run()
    : measureResidency(Number(residency));
void fixture.catch((error) => {
  const output = document.querySelector("output")!;
  output.value = String(error);
  output.dataset.ready = "true";
});

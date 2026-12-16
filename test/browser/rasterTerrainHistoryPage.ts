import { windowBounds } from "../../src/surface/surfaceGround";
import { countBackground } from "./surfaceFixturePage";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";
import vtkPlaneSource from "@kitware/vtk.js/Filters/Sources/PlaneSource";
import { createStreamingScene, globe, terrainRgb } from "../../src/scene/index";
import type { ImageryTile } from "../../src/surface/imagery";
import { tessellatePatch } from "../../src/surface/surfacePatch";
import { lookAt } from "../../src/core/sceneCamera";
import { createSceneFrame, sceneToGeodetic } from "../../src/core/sceneFrame";
import {
  createSurfaceMember,
  patchDraw,
} from "../../src/surface/surfaceMember";
import { createTerrainSurfaceSource } from "../../src/surface/terrainHeight";
import {
  mercatorYToLatitude,
  tileKey,
  tileRectangle,
} from "../../src/core/webMercator";
import { createSceneHost } from "../../src/webgpu/sceneHost";
import { createSurfaceLayer } from "../../src/surface/webgpu/surfaceLayer";

const viewport = [128, 128] as const;
const globeTile = { z: 14, x: 2885, y: 7120 };
const { west, east } = tileRectangle(globeTile);
const frame = createSceneFrame({
  longitude: (west + east) / 2,
  latitude: mercatorYToLatitude((globeTile.y + 0.5) / 2 ** globeTile.z),
  height: 0,
});
const camera = (altitude: number) =>
  lookAt([0, 0, altitude], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: viewport,
    verticalFov: 2 * Math.atan(0.5),
  });

const changeViewportWithinFrame = async (container: HTMLElement) => {
  const host = createSceneHost({ container });
  const plane = vtkPlaneSource.newInstance({
    origin: [-10, -10, 0],
    point1: [10, -10, 0],
    point2: [-10, 10, 0],
  });
  const mapper = vtkMapper.newInstance();
  mapper.setInputConnection(plane.getOutputPort());
  const actor = vtkActor.newInstance();
  actor.setMapper(mapper);
  actor.getProperty().setLighting(false);
  host.renderer.addActor(actor);
  await host.ready();
  const timestamp = await new Promise<number>(requestAnimationFrame);
  const tick = { timestamp, intervalMs: null };
  host.setCamera(camera(2));
  actor.getProperty().setColor(0, 0, 1);
  host.render(tick);

  host.setCamera(
    lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: viewport,
      calibration: {
        viewportCssPx: [32, 32, 64, 64],
        imageSizePx: [64, 64],
        fx: 64,
        fy: 64,
        cx: 32,
        cy: 32,
      },
    }),
  );
  actor.getProperty().setColor(1, 0, 0);
  host.render(tick);
  document.body.dataset.result = "viewport changed";
};

const globeSeam = async (partial = false) => {
  const host = createSceneHost({
    container: document.querySelector<HTMLElement>("#view")!,
    background: [1, 0, 1],
  });
  const segments = partial ? 64 : 16;
  const layer = createSurfaceLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    segments,
    capacity: 2,
  });
  const z = partial ? 14 : 2;
  const size = 2 ** z;
  const origin = createSceneFrame({
    longitude: Math.PI / (partial ? size : 2 * size),
    latitude: 0,
    height: 0,
  });
  const color = [0, 1, 0, 1] as const;
  // The fine tile covers the western half of the coarse north edge.
  const tiles = [
    { z, x: size / 2, y: size / 2 },
    { z: z + 1, x: size, y: size - 1 },
  ];
  try {
    host.addLayer(layer);
    host.setCamera(
      partial
        ? lookAt([0, 300, -40], [0, 0, -135], [0, 0, 1], {
            viewportCssPx: viewport,
            verticalFov: 1.2,
          })
        : lookAt([0, -150_000, 150_000], [0, 0, 0], [0, 0, 1], {
            viewportCssPx: viewport,
            verticalFov: Math.PI / 4,
          }),
    );
    await host.ready();
    const draws = tiles.map((tile) =>
      patchDraw(
        tessellatePatch(origin, tile, {
          segments,
          dataError: partial && tile.z === z ? 100 : 0,
        }),
      ),
    );
    layer.setEntries(
      draws.map((draw) => ({
        ...draw,
        id: tileKey(draw.tile),
        colorA: color,
        colorB: color,
        checks: 0,
        split: 0,
      })),
      [],
    );
    host.render({ timestamp: 0, intervalMs: null });
    const { data } = await host.readColorPixels();
    // Looking south below the surface, the exposed eastern skirt is on the left.
    if (partial)
      return [32, 96].map((x) => {
        const pixel = (64 * viewport[0] + x) * 4;
        return Array.from(data.subarray(pixel, pixel + 3));
      });
    return countBackground(data);
  } finally {
    host.dispose();
  }
};

const seamViews = async () => {
  const host = createSceneHost({
    container: document.querySelector<HTMLElement>("#view")!,
    background: [1, 0, 1],
  });
  const segments = 16;
  const layer = createSurfaceLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    segments,
    capacity: 4,
  });
  const color = [0, 1, 0, 1] as const;
  let holes = 0;
  try {
    host.addLayer(layer);
    await host.ready();
    // Two adjacent children meet a poleward edge. The first window spans
    // a complete coarse tile, the last is smaller than one coarse cell.
    for (const gap of [1, 2, 5]) {
      const scale = 2 ** gap;
      const targetX = 4 * scale + scale / 2;
      const origin = createSceneFrame({
        longitude: Math.PI / 8,
        latitude: mercatorYToLatitude(2 / 8),
        height: 0,
      });
      const base = patchDraw(
        tessellatePatch(origin, { z: 3, x: 4, y: 1 }, { segments }),
      );
      const tile = { z: 3 + gap - 1, x: Math.floor(targetX / 2), y: scale - 1 };
      const other = { ...tile, x: tile.x - 1 };
      const north = (baseTile: typeof tile) => ({
        ...base,
        tile: baseTile,
        bounds: windowBounds(origin, base.patch, baseTile, base.skirt),
      });
      const fine = (x: number) =>
        patchDraw(
          tessellatePatch(
            origin,
            { z: 3 + gap, x, y: 2 * scale },
            { segments },
          ),
        );
      const draws = [base, fine(targetX - 1), fine(targetX)];
      for (const draw of [
        draws,
        ...(gap === 1 ? [] : [[north(other), north(tile), ...draws.slice(1)]]),
      ]) {
        layer.setEntries(
          draw.map((entry) => ({
            ...entry,
            id: tileKey(entry.tile),
            colorA: color,
            colorB: color,
            checks: 0,
            split: 0,
          })),
        );
        for (const angle of [0, -1.5, 1.5]) {
          const h = 180000 / scale;
          host.setCamera(
            lookAt([0, h * angle, h], [0, 0, 0], [0, 1, 0], {
              viewportCssPx: viewport,
              verticalFov: 0.39,
            }),
          );
          host.render({ timestamp: performance.now(), intervalMs: null });
          holes += countBackground((await host.readColorPixels()).data);
        }
      }
    }
    return holes;
  } finally {
    host.dispose();
  }
};

const run = async () => {
  if (new URLSearchParams(location.search).has("partial"))
    return globeSeam(true);
  if (new URLSearchParams(location.search).has("junction")) return seamViews();
  if (new URLSearchParams(location.search).has("seam")) return globeSeam();
  const container = document.querySelector<HTMLElement>("#view")!;
  if (new URLSearchParams(location.search).has("viewportMargins")) {
    await changeViewportWithinFrame(container);
    return;
  }
  let scheduled = 0;
  const host = createSceneHost({
    container,
    scheduleRender: () => {
      scheduled += 1;
    },
  });
  const segments = 16;
  const imagery = { tileSize: 128, maximumTiles: 32 };
  const layer = createSurfaceLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    segments,
    capacity: 128,
    rasterLayers: [
      { tileSize: imagery.tileSize, capacity: imagery.maximumTiles },
    ],
  });
  const member = createSurfaceMember(host.memberContext(), {
    frame,
    source: createTerrainSurfaceSource(frame, {
      template: "/terrain/{z}/{x}/{y}.png",
      tileSize: 32,
      maxZoom: globeTile.z,
      encoding: "terrarium",
      reference: { kind: "ellipsoidal" },
      minimumHeight: -1800,
      maximumHeight: 0,
      finestError: 4,
      segments,
    }),
    maximumPatches: 128,
    maximumZoom: globeTile.z,
    rasterLayers: [
      { ...imagery, template: "/seed/{z}/{x}/{y}.png", maxZoom: 0 },
    ],
  });
  const color = [0.2, 0.2, 0.2, 1] as const;
  host.addMember(member, layer, ({ drawn, rasterLayers }) => {
    layer.setEntries(
      drawn.map((draw) => ({
        ...draw,
        id: tileKey(draw.tile),
        colorA: color,
        colorB: color,
        split: 1,
        checks: 0,
      })),
      rasterLayers,
    );
  });

  const settle = async () => {
    for (;;) {
      const before = scheduled;
      await host.ready();
      const frame = host.render({
        timestamp: performance.now(),
        intervalMs: null,
      });
      const uploadsPending = frame?.uploadsPending ?? true;
      if (
        !uploadsPending &&
        !member.workInputs().work.operations &&
        before === scheduled
      )
        return;
      await new Promise(requestAnimationFrame);
    }
  };
  const elevationAtCenter = () => {
    const hit = layer.pick(viewport[0] / 2, viewport[1] / 2);
    return hit
      ? Math.round(sceneToGeodetic(frame, hit.scenePoint).height)
      : null;
  };

  try {
    const history = new URLSearchParams(location.search).get("history");
    const finalCamera = camera(3000);
    if (history === "gesture") host.beginInteraction();
    if (history === "zoom" || history === "zoom-pan") {
      host.setCamera(camera(1000));
      await settle();
    }
    if (history === "pan" || history === "zoom-pan") {
      host.setCamera(
        lookAt([700, 400, 2800], [700, 400, 0], [0, 1, 0], {
          viewportCssPx: viewport,
        }),
      );
      await settle();
    }
    host.setCamera(finalCamera);
    await settle();
    if (history === "gesture") host.endInteraction();
    // Start both final views with the same imagery history.
    member.setRasterSource(0, {
      ...imagery,
      template: "/imagery/{z}/{x}/{y}.png",
      maxZoom: globeTile.z,
      targetTexelSize: 0.75,
    });
    await settle();
    const { data, width, height } = await host.readColorPixels();
    const offset = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return {
      elevation: elevationAtCenter(),
      color: Array.from(data.subarray(offset, offset + 3)),
    };
  } finally {
    host.dispose();
  }
};

const rasterFrames = async (lookAtSky: boolean) => {
  const host = createSceneHost({
    container: document.querySelector<HTMLElement>("#view")!,
  });
  const layer = createSurfaceLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    segments: 16,
    capacity: 1,
    rasterLayers: [{ tileSize: 1, capacity: 2 }],
  });
  const patch = tessellatePatch(frame, globeTile, { segments: 16 });
  const color = [0, 0, 0, 1] as const;
  const entry = {
    ...patchDraw(patch),
    id: tileKey(globeTile),
    colorA: color,
    colorB: color,
    checks: 0,
    split: 0,
  };
  const bitmap = (red: number, blue: number): ImageryTile => ({
    tile: globeTile,
    size: 1,
    pixels: new Uint8Array([red, 0, blue, 255]),
  });
  const sample = async () => {
    const { data, width, height } = await host.readColorPixels();
    const index = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return Array.from(data.subarray(index, index + 3));
  };
  try {
    host.addLayer(layer);
    host.setCamera(camera(1000));
    await host.ready();
    const original = bitmap(240, 0);
    layer.setEntries([entry], [[original]]);
    host.render({ timestamp: 0, intervalMs: null });
    host.render({ timestamp: 500, intervalMs: null });
    const before = await sample();
    if (lookAtSky) {
      layer.setEntries([], []);
      host.setCamera(
        lookAt([0, 0, 1000], [0, 0, 2000], [0, 1, 0], {
          viewportCssPx: viewport,
        }),
      );
      host.render({ timestamp: 1000, intervalMs: null });
      const sky = await sample();
      layer.setEntries([entry], [[original]]);
      host.setCamera(camera(1000));
      host.render({ timestamp: 1500, intervalMs: null });
      return { before, sky, resumed: await sample() };
    }
    layer.setEntries([entry], [[bitmap(0, 240)]]);
    host.render({ timestamp: 1000, intervalMs: null });
    const start = await sample();
    host.render({ timestamp: 1125, intervalMs: null });
    const middle = await sample();
    host.render({ timestamp: 1250, intervalMs: null });
    const end = await sample();
    return { before, start, middle, end };
  } finally {
    host.dispose();
  }
};

const lateTerrainNeighbor = async () => {
  const join = createSceneFrame({
    longitude: east,
    latitude: mercatorYToLatitude((globeTile.y + 0.5) / 2 ** globeTile.z),
    height: 0,
  });
  const localCamera = (x: number) =>
    lookAt([x, 0, 280], [x, 0, 0], [0, 1, 0], {
      viewportCssPx: viewport,
      verticalFov: 2 * Math.atan(0.4),
    });
  const errors: string[] = [];
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame: join,
    initialCamera: localCamera(-180),
    onError: (error) => errors.push(String(error)),
  });
  const { layer } = await viewer.add(
    globe({
      terrain: terrainRgb({
        url: "/join-dem/{z}/{x}/{y}.png",
        encoding: "terrarium",
        tileSize: 8,
        maxZoom: globeTile.z,
        minimumHeight: -100,
        maximumHeight: 240,
        finestError: 4,
      }),
      maximumZoom: globeTile.z,
      maximumErrorCssPx: 0.25,
    }),
  ).ready;
  const westId = tileKey(globeTile);
  const eastId = tileKey({ ...globeTile, x: globeTile.x + 1 });
  const painted = (ids: readonly string[], act = () => {}) =>
    new Promise<void>((resolve, reject) => {
      const off = viewer.onFrame((_camera, report) => {
        const patches = layer.presentedFrame()?.entries;
        if (
          !errors.length &&
          (report.uploadsPending ||
            report.uploadJobs > 0 ||
            viewer.stats().requests.pending ||
            !ids.every((id) =>
              patches?.some(({ patch }) => tileKey(patch.tile) === id),
            ))
        )
          return;
        off();
        if (errors.length) reject(new Error(errors.join("\n")));
        else resolve();
      });
      act();
      viewer.invalidate();
    });
  try {
    await painted([westId]);
    const westBefore = layer.referenceHeightAt(join, [-1, 0, 0]);
    const releaseEast = (
      window as Window & { releaseEastTerrain?: () => Promise<void> }
    ).releaseEastTerrain!;
    await releaseEast();
    await painted([westId, eastId], () =>
      viewer.navigation.setCamera(localCamera(0)),
    );
    await painted([westId, eastId]);
    const westAfter = layer.referenceHeightAt(join, [-1, 0, 0]);
    const eastAfter = layer.referenceHeightAt(join, [1, 0, 0]);
    return { westBefore, westAfter, eastAfter };
  } finally {
    viewer.dispose();
  }
};

const offscreenClearance = async () => {
  const errors: string[] = [];
  const viewer = createStreamingScene({
    container: document.querySelector<HTMLElement>("#view")!,
    frame,
    initialCamera: camera(500),
    onError: (error) => errors.push(String(error)),
  });
  const { layer } = await viewer.add(
    globe({
      terrain: terrainRgb({
        url: "/clearance-dem/{z}/{x}/{y}.png",
        encoding: "terrarium",
        tileSize: 8,
        maxZoom: globeTile.z,
        minimumHeight: 0,
        maximumHeight: 200,
        finestError: 4,
      }),
      maximumZoom: globeTile.z,
      maximumErrorCssPx: 0.25,
    }),
  ).ready;
  const painted = (ready: () => boolean, act = () => {}) =>
    new Promise<void>((resolve, reject) => {
      const off = viewer.onFrame(() => {
        if (!errors.length && !ready()) return;
        off();
        if (errors.length) reject(new Error(errors.join("\n")));
        else resolve();
      });
      act();
      viewer.invalidate();
    });
  const overhead = () => layer.referenceHeightAt(frame, [0, 0, 0]) === 192;
  try {
    await painted(overhead);
    await painted(
      () => layer.pick(64, 64) === undefined,
      () =>
        viewer.navigation.setCamera(
          lookAt([0, 0, 500], [0, 0, 1000], [0, 1, 0], {
            viewportCssPx: viewport,
          }),
        ),
    );
    const sky = layer.pick(64, 64) === undefined;
    viewer.navigation.fit({ center: [0, 0, 0], radius: 1 });
    const height = sceneToGeodetic(
      frame,
      viewer.navigation.camera().eye,
    ).height;
    return { sky, height };
  } finally {
    viewer.dispose();
  }
};

const scenario = new URLSearchParams(location.search);
(scenario.has("join")
  ? lateTerrainNeighbor()
  : scenario.has("clearance")
    ? offscreenClearance()
    : scenario.has("fade") || scenario.has("sky")
      ? rasterFrames(scenario.has("sky"))
      : run()
).then(
  (result) => {
    document.body.dataset.result = JSON.stringify(result);
  },
  (error) => {
    document.body.dataset.error = String(error);
  },
);

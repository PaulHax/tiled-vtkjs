import {
  createSceneFrame,
  geodeticFromDegrees,
  lookAt,
} from "../../src/webgpu";
import { sceneToGeodetic } from "../../src/core/sceneFrame";
import { tileKey, type TileId } from "../../src/core/webMercator";
import type {
  GeneratedImagerySource,
  ImagerySource,
} from "../../src/surface/imagery";
import { createSurfaceMember } from "../../src/surface/surfaceMember";
import { createTerrainSurfaceSource } from "../../src/surface/terrainHeight";
import { imageryPageOptions } from "../../src/surface/webgpu/rasterPage";
import { createSurfaceLayer } from "../../src/surface/webgpu/surfaceLayer";
import { createSceneHost } from "../../src/webgpu/sceneHost";
import { levelColor, PRIOR_HEIGHT, STARTUP_ORIGIN } from "./surfaceStartup";

const viewRect = [192, 128] as const;
const edges = 16;
const frameState = createSceneFrame(
  geodeticFromDegrees(
    STARTUP_ORIGIN.longitude,
    STARTUP_ORIGIN.latitude,
    PRIOR_HEIGHT,
  ),
);
const parameters = new URLSearchParams(location.search);
const painted = parameters.get("imagery") === "painted";
const destination =
  Number(parameters.get("target") ?? PRIOR_HEIGHT) - frameState.origin.height;
const pitch = (Number(parameters.get("tilt") ?? 0) * Math.PI) / 180;
const viewCamera = lookAt(
  [0, -3000 * Math.sin(pitch), destination + 3000 * Math.cos(pitch)],
  [0, 0, destination],
  [0, 1, 0],
  { viewportCssPx: viewRect, verticalFov: Math.PI / 3 },
);

const renderedImagery: GeneratedImagerySource<TileId> = {
  kind: "generated",
  tileSize: 64,
  maxZoom: 15,
  maximumTiles: 256,
  dataTile: (mapTile) => mapTile,
  request: (mapTile) => ({ lane: "decode", run: () => ({ value: mapTile }) }),
  byteLength: () => 64,
  image: (mapTile, testData) => ({
    tile: mapTile,
    size: 64,
    painted: testData,
  }),
  painter: () => ({
    paint(commandEncoder, target, bitmap) {
      const [r, g, b] = levelColor(bitmap.tile.z);
      commandEncoder
        .beginRenderPass({
          colorAttachments: [
            {
              view: target,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: r / 255, g: g / 255, b: b / 255, a: 1 },
            },
          ],
        })
        .end();
    },
    release() {},
    residentBytes: () => 0,
    dispose() {},
  }),
};

const imageryLayer: ImagerySource = painted
  ? renderedImagery
  : {
      template: "/imagery/{z}/{x}/{y}.png",
      tileSize: 64,
      maxZoom: 15,
      maximumTiles: 256,
    };

const responseBody = document.body;

type TestFixture = {
  requests(): string[];
  release(except: readonly string[]): number;
  probe(): { centre: number[]; heights: (number | null)[] };
  colors(): Record<string, number>;
};

const runFixture = async () => {
  let renderedFrames = 0;
  let queued = 0;
  let midpoint: number[] = [];
  let pixelData: ArrayLike<number> = [];
  // Defer elevation outside the queue to leave slots for imagery.
  const requested: string[] = [];
  const blocked = new Set<string>();
  // At level 10, provisional ground lies within centimeters of the surface.
  const terrain = createTerrainSurfaceSource(frameState, {
    template: "/terrain/{z}/{x}/{y}.png",
    tileSize: 32,
    maxZoom: 14,
    encoding: "terrarium",
    reference: { kind: "ellipsoidal" },
    minimumHeight: -50,
    maximumHeight: 200,
    finestError: 4,
    segments: edges,
  });
  const fixtureSource: typeof terrain = {
    ...terrain,
    request(mapTile, preparation, lookup) {
      const stage = terrain.request(mapTile, preparation, lookup);
      const keyName = tileKey(mapTile);
      if (!requested.includes(keyName)) {
        requested.push(keyName);
        blocked.add(keyName);
      }
      return { ...stage, canStart: () => !blocked.has(keyName) };
    },
  };
  (window as unknown as { fixture: TestFixture }).fixture = {
    requests: () => [...requested],
    release(except) {
      for (const keyName of blocked)
        if (!except.includes(keyName)) blocked.delete(keyName);
      viewHost.resources.requests.pump();
      return renderedFrames;
    },
    probe: () => ({ centre: midpoint, heights: sampleHeights() }),
    colors() {
      const totals: Record<string, number> = {};
      for (let index = 0; index < pixelData.length; index += 4) {
        const keyName = `${pixelData[index]},${pixelData[index + 1]},${pixelData[index + 2]}`;
        totals[keyName] = (totals[keyName] ?? 0) + 1;
      }
      return totals;
    },
  };
  const viewHost = createSceneHost({
    container: document.querySelector<HTMLElement>("#view")!,
    background: [1, 0, 1],
    scheduleRender: () => {
      queued += 1;
    },
  });
  const mapLayer = createSurfaceLayer({
    renderer: viewHost.renderer,
    device: viewHost.device,
    resources: viewHost.resources,
    segments: edges,
    capacity: 256,
    rasterLayers: [imageryPageOptions(imageryLayer)],
  });
  const member = createSurfaceMember(viewHost.memberContext(), {
    frame: frameState,
    source: fixtureSource,
    maximumPatches: 256,
    rasterLayers: [imageryLayer],
  });
  const shade = [0, 0, 0, 1] as const;
  viewHost.addMember(member, mapLayer, ({ drawn: visible, rasterLayers }) =>
    mapLayer.setEntries(
      visible.map((draw) => ({
        ...draw,
        id: tileKey(draw.tile),
        colorA: shade,
        colorB: shade,
        split: 1,
        checks: 0,
      })),
      rasterLayers,
    ),
  );
  const sampleHeights = () => {
    const elevations: (number | null)[] = [];
    for (let currentRow = 0; currentRow < 4; currentRow += 1)
      for (let col = 0; col < 6; col += 1) {
        const hit = mapLayer.pick(
          ((col + 0.5) / 6) * viewRect[0],
          ((currentRow + 0.5) / 4) * viewRect[1],
        );
        elevations.push(
          hit ? sceneToGeodetic(frameState, hit.scenePoint).height : null,
        );
      }
    return elevations;
  };
  let coverage = false;
  let interiors = 0;
  viewHost.setCamera(viewCamera);
  for (;;) {
    await viewHost.ready();
    const initial = queued;
    const summary = viewHost.render({
      timestamp: performance.now(),
      intervalMs: null,
    });
    renderedFrames += 1;
    const { data: testData } = await viewHost.readColorPixels();
    pixelData = testData;
    let backdrop = 0;
    for (let index = 0; index < testData.length; index += 4)
      if (
        testData[index]! > 240 &&
        testData[index + 1]! < 16 &&
        testData[index + 2]! > 240
      )
        backdrop += 1;
    if (!backdrop) coverage = true;
    if (coverage) interiors += backdrop;
    const mid =
      (Math.floor(viewRect[1] / 2) * viewRect[0] + viewRect[0] / 2) * 4;
    midpoint = [...testData.subarray(mid, mid + 3)];
    responseBody.dataset.covered = String(coverage);
    responseBody.dataset.holes = String(interiors);
    const { active, pending: inFlight } = viewHost.resources.requests.stats();
    const quiet =
      !(summary?.uploadsPending ?? true) &&
      initial === queued &&
      !active.network &&
      !active.decode &&
      inFlight === blocked.size;
    if (quiet) responseBody.dataset.quiet = String(renderedFrames);
    else delete responseBody.dataset.quiet;
    await new Promise(requestAnimationFrame);
  }
};

runFixture().catch((error: unknown) => {
  document.body.dataset.error = String(error);
});

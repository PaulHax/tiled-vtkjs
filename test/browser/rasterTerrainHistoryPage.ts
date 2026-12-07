import { lookAt } from "../../src/core/sceneCamera";
import { createSceneFrame, sceneToGeodetic } from "../../src/core/sceneFrame";
import { createSurfaceMember } from "../../src/core/surfaceMember";
import { createTerrainSurfaceSource } from "../../src/core/terrainHeight";
import {
  mercatorYToLatitude,
  tileKey,
  tileRectangle,
} from "../../src/core/webMercator";
import { createSceneHost } from "../../src/webgpu/sceneHost";
import { createSurfaceLayer } from "../../src/webgpu/surfaceLayer";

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

const run = async () => {
  const container = document.querySelector<HTMLElement>("#view")!;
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
    submissions: host.submissions,
    memory: host.memory,
    segments,
    capacity: 64,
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
    maximumPatches: 64,
    maximumZoom: globeTile.z,
    rendererBytes: layer.capacityBytes(),
    rasterLayers: [
      { ...imagery, template: "/seed/{z}/{x}/{y}.png", maxZoom: 0 },
    ],
    presentedPatches: () =>
      layer.presentedFrame()?.entries.map(({ patch }) => patch) ?? [],
  });
  const color = [0.2, 0.2, 0.2, 1] as const;
  host.addMember(member, layer, ({ drawn, rasterLayers, rasterTargets }) => {
    layer.setEntries(
      drawn.map((patch) => ({
        id: tileKey(patch.tile),
        patch,
        colorA: color,
        colorB: color,
        split: 1,
        checks: 0,
      })),
      rasterLayers,
      rasterTargets,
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
        !member.governorInputs().work.operations &&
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
    const visitedDetail = new URLSearchParams(location.search).has(
      "visitedDetail",
    );
    const finalCamera = camera(3000);
    host.setCamera(visitedDetail ? camera(1000) : finalCamera);
    await settle();
    const initialElevation = elevationAtCenter();
    if (visitedDetail) {
      host.setCamera(finalCamera);
      await settle();
    }
    // Start both final views with the same imagery history.
    member.setRasterSource(0, {
      ...imagery,
      template: "/imagery/{z}/{x}/{y}.png",
      maxZoom: globeTile.z,
    });
    await settle();
    const { data, width, height } = await host.readColorPixels();
    const offset = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return {
      initialElevation,
      elevation: elevationAtCenter(),
      color: Array.from(data.subarray(offset, offset + 3)),
    };
  } finally {
    host.dispose();
  }
};

run().then(
  (result) => {
    document.body.dataset.result = JSON.stringify(result);
  },
  (error) => {
    document.body.dataset.error = String(error);
  },
);

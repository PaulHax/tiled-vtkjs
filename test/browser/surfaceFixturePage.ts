import type { SceneFrame } from "../../src/webgpu";
import { createSceneHost } from "../../src/webgpu/sceneHost";
import { createSurfaceMember } from "../../src/surface/surfaceMember";
import { createTerrainSurfaceSource } from "../../src/surface/terrainHeight";
import { createSurfaceLayer } from "../../src/surface/webgpu/surfaceLayer";
import { tileKey } from "../../src/core/webMercator";

type SurfaceOptions = {
  relief?: boolean;
  fallbackHeight?: number;
  capacity?: number;
  imageryLimit?: number;
  minZoom?: number;
  maxZoom?: number;
  farImageryFalloff?: number;
};

export const createTestSurface = (
  frame: SceneFrame,
  {
    relief = false,
    fallbackHeight,
    capacity = 256,
    imageryLimit = capacity,
    minZoom,
    maxZoom = 15,
    farImageryFalloff,
  }: SurfaceOptions = {},
) => {
  const segments = 16;
  let scheduled = 0;
  const host = createSceneHost({
    container: document.querySelector<HTMLElement>("#view")!,
    background: [1, 0, 1],
    scheduleRender: () => {
      scheduled += 1;
    },
  });
  const layer = createSurfaceLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    segments,
    capacity,
    rasterLayers: [{ tileSize: 64, capacity }],
  });
  const member = createSurfaceMember(host.memberContext(), {
    frame,
    source: createTerrainSurfaceSource(frame, {
      template: "/terrain/{z}/{x}/{y}.png",
      tileSize: 32,
      maxZoom: relief ? 10 : 15,
      encoding: "terrarium",
      reference: { kind: "ellipsoidal" },
      minimumHeight: relief ? -500 : -50,
      maximumHeight: relief ? 1500 : 200,
      finestError: 4,
      sampleOverlay:
        fallbackHeight === undefined
          ? undefined
          : () => ({ height: fallbackHeight, weight: 0 }),
      segments,
    }),
    maximumPatches: capacity,
    farImageryFalloff,
    rasterLayers: [
      {
        template: "/imagery/{z}/{x}/{y}.png",
        tileSize: 64,
        minZoom,
        maxZoom,
        maximumTiles: imageryLimit,
      },
    ],
  });
  const color = [0, 0, 0, 1] as const;
  host.addMember(member, layer, ({ drawn, rasterLayers }) =>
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
    ),
  );

  return { host, layer, member, scheduleCount: () => scheduled };
};
export const countBackground = (data: ArrayLike<number>, start = 0) => {
  let count = 0;
  for (let i = start; i < data.length; i += 4) {
    if (data[i]! > 240 && data[i + 1]! < 16 && data[i + 2]! > 240) count++;
  }
  return count;
};

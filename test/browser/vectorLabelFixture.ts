import { lookAt, type SceneCamera } from "../../src/core/sceneCamera";

export const TILE = { z: 14, x: 2621, y: 6331 } as const;
export const VIEWPORT = [400, 300] as const;
export const ORIGIN = { u: 1350, v: 1700 } as const;

const coordinates = (u: number, v: number) => {
  const tilesPerAxis = 2 ** TILE.z;
  const longitude = ((TILE.x + u / 4096) / tilesPerAxis) * 360 - 180;
  const projectedMap = Math.PI * (1 - (2 * (TILE.y + v / 4096)) / tilesPerAxis);
  return {
    lon: longitude,
    lat: (Math.atan(Math.sinh(projectedMap)) * 180) / Math.PI,
  };
};

export const origin = coordinates(ORIGIN.u, ORIGIN.v);
const RADIANS_PER_DEGREE = 111_320;

export const metresAt = (u: number, v: number) => {
  const { lon: longitude, lat: latitude } = coordinates(u, v);
  return {
    east:
      (longitude - origin.lon) *
      RADIANS_PER_DEGREE *
      Math.cos((origin.lat * Math.PI) / 180),
    north: (latitude - origin.lat) * RADIANS_PER_DEGREE,
  };
};

export const SPRINGFIELD = { u: 2100, v: 1400 } as const;
export const NORTH_HAVERBROOK = { u: 1700, v: 2500 } as const;
export const SEA_LINE = [
  { u: 200, v: 1000 },
  { u: 600, v: 900 },
  { u: 1100, v: 1050 },
] as const;

export const ridgeHeight = (latitude: number) => {
  const north = (latitude - origin.lat) * RADIANS_PER_DEGREE;
  return 500 * Math.exp(-(((north + 600) / 80) ** 2));
};

const cityCenter = metresAt(SPRINGFIELD.u, SPRINGFIELD.v);
const northRidge = metresAt(0, 1280).north;

/** A 1500 m ridge rises above the projected corners. */
export const crestHeight = (latitude: number) => {
  const north = (latitude - origin.lat) * RADIANS_PER_DEGREE - northRidge;
  return 1500 * Math.exp(-((north / 40) ** 2));
};

const viewCamera = (
  cameraPosition: readonly [number, number, number],
  destination: readonly [number, number, number],
  up: readonly [number, number, number],
): SceneCamera =>
  lookAt([...cameraPosition], [...destination], [...up], {
    viewportCssPx: VIEWPORT,
    verticalFov: Math.PI / 3,
    devicePixelRatio: 1,
  });

const suburb = metresAt(NORTH_HAVERBROOK.u, NORTH_HAVERBROOK.v);

export const VIEWS = {
  nadir: viewCamera([0, 0, 1200], [0, 0, 0], [0, 1, 0]),
  turned: viewCamera([0, 0, 1200], [0, 0, 0], [0, -1, 0]),
  behindRidge: viewCamera(
    [suburb.east, -2000, 250],
    [suburb.east, suburb.north, 0],
    [0, 0, 1],
  ),
  beforeRidge: viewCamera(
    [suburb.east, 1200, 250],
    [suburb.east, suburb.north, 0],
    [0, 0, 1],
  ),
  crest: viewCamera(
    [cityCenter.east, cityCenter.north - 300, 150],
    [
      cityCenter.east,
      cityCenter.north - 300 + Math.cos((50 * Math.PI) / 180),
      150 + Math.sin((50 * Math.PI) / 180),
    ],
    [0, 0, 1],
  ),
} as const;

export type ViewName = keyof typeof VIEWS;

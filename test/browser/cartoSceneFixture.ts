import { lookAt } from "../../src/core/sceneCamera";

export const TILE = { z: 14, x: 2621, y: 6331 } as const;
export const VIEWPORT = [512, 384] as const;
const FIELD_OF_VIEW = Math.PI / 3;

const coordinates = (u: number, v: number) => {
  const tilesPerAxis = 2 ** TILE.z;
  const longitude = ((TILE.x + u / 4096) / tilesPerAxis) * 360 - 180;
  const projectedMap = Math.PI * (1 - (2 * (TILE.y + v / 4096)) / tilesPerAxis);
  return {
    lon: longitude,
    lat: (Math.atan(Math.sinh(projectedMap)) * 180) / Math.PI,
  };
};

export const origin = coordinates(2048, 2048);

/** Tile width in fixture units. */
export const CITY = { u: 2900, v: 1500 } as const;
export const NEIGHBOURHOOD = { u: 1300, v: 1850 } as const;

const RADIANS_PER_DEGREE = 111_320;
const latitudeCosine = Math.cos((origin.lat * Math.PI) / 180);
/** Zoom 15 ground scale for a 512 CSS pixel tile. */
const pixelSizeMetres = (40_075_016.686 * latitudeCosine) / (512 * 2 ** 15);
const focalLength = VIEWPORT[1] / 2 / Math.tan(FIELD_OF_VIEW / 2);
const cameraHeight = pixelSizeMetres * focalLength;

export const VIEW = lookAt([0, 0, cameraHeight], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: VIEWPORT,
  verticalFov: FIELD_OF_VIEW,
  devicePixelRatio: 1,
});

export const screenOf = ({ u, v }: { u: number; v: number }) => {
  const { lon: longitude, lat: latitude } = coordinates(u, v);
  const east = (longitude - origin.lon) * RADIANS_PER_DEGREE * latitudeCosine;
  const north = (latitude - origin.lat) * RADIANS_PER_DEGREE;
  return {
    x: VIEWPORT[0] / 2 + east / pixelSizeMetres,
    y: VIEWPORT[1] / 2 - north / pixelSizeMetres,
  };
};

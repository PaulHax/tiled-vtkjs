/** The latitude where the square Web Mercator world ends, about 85.0511 degrees. */
export const MAX_MERCATOR_LATITUDE = Math.atan(Math.sinh(Math.PI));

export type TileId = {
  readonly z: number;
  readonly x: number;
  readonly y: number;
};

/** Longitudes and latitudes in radians. */
export type GeodeticRectangle = {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
};

/** Normalized Mercator Y: 0 at the north edge of the world, 1 at the south. */
export const latitudeToMercatorY = (latitude: number): number =>
  (1 - Math.asinh(Math.tan(latitude)) / Math.PI) / 2;

export const mercatorYToLatitude = (y: number): number =>
  Math.atan(Math.sinh(Math.PI * (1 - 2 * y)));

export const tileRectangle = ({ z, x, y }: TileId): GeodeticRectangle => {
  const n = 2 ** z;
  return {
    west: (x / n) * 2 * Math.PI - Math.PI,
    east: ((x + 1) / n) * 2 * Math.PI - Math.PI,
    north: mercatorYToLatitude(y / n),
    south: mercatorYToLatitude((y + 1) / n),
  };
};

export const tileContaining = (
  longitude: number,
  latitude: number,
  z: number,
): TileId => {
  const n = 2 ** z;
  const clamp = (v: number) => Math.min(n - 1, Math.max(0, Math.floor(v)));
  return {
    z,
    x: clamp(((longitude + Math.PI) / (2 * Math.PI)) * n),
    y: clamp(latitudeToMercatorY(latitude) * n),
  };
};

export const tileChildren = ({ z, x, y }: TileId): TileId[] => [
  { z: z + 1, x: 2 * x, y: 2 * y },
  { z: z + 1, x: 2 * x + 1, y: 2 * y },
  { z: z + 1, x: 2 * x, y: 2 * y + 1 },
  { z: z + 1, x: 2 * x + 1, y: 2 * y + 1 },
];

export const tileParent = ({ z, x, y }: TileId): TileId | undefined =>
  z > 0 ? { z: z - 1, x: Math.floor(x / 2), y: Math.floor(y / 2) } : undefined;

export const tileKey = ({ z, x, y }: TileId): string => `${z}/${x}/${y}`;

export const parseTileKey = (identifier: string): TileId => {
  const [z, x, y] = identifier.split("/");
  return { z: Number(z), x: Number(x), y: Number(y) };
};

export const keyAtZoom = (mapTile: TileId, upperBound: number): TileId => {
  if (mapTile.z <= upperBound) return mapTile;
  const divisor = 2 ** (mapTile.z - upperBound);
  return {
    z: upperBound,
    x: Math.floor(mapTile.x / divisor),
    y: Math.floor(mapTile.y / divisor),
  };
};

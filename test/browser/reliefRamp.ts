export const RAMP_ORIGIN = { longitude: 5, latitude: 52 } as const;
export const RAMP_BASE = 200;
const EAST_LIMIT = 120_000;
const SOUTH_LIMIT = 80_000;

export const mercatorX = (longitudeDegrees: number) =>
  (longitudeDegrees + 180) / 360;

export const mercatorY = (latitudeDegrees: number) => {
  const lat = (latitudeDegrees * Math.PI) / 180;
  return (1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2;
};

const originX = mercatorX(RAMP_ORIGIN.longitude);
const originY = mercatorY(RAMP_ORIGIN.latitude);
export const rampHeight = (pixelX: number, pixelY: number) =>
  RAMP_BASE +
  EAST_LIMIT * (pixelX - originX) +
  SOUTH_LIMIT * (pixelY - originY);

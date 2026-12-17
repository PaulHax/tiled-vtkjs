import sharp from "sharp";
import { rampHeight } from "./reliefRamp";
const TERRAIN_SIZE = 32;
/** Pixel color identifies the source zoom. */
export const levelColor = (zoom: number) => [
  (zoom * 53) % 256,
  (zoom * 97 + 40) % 256,
  (zoom * 151 + 80) % 256,
];
export const terrainTile = (
  relief: boolean,
  z: number,
  x: number,
  y: number,
  heightAt = rampHeight,
) => {
  const pixels = Buffer.alloc(TERRAIN_SIZE * TERRAIN_SIZE * 3);
  const world = 2 ** z;
  for (let row = 0; row < TERRAIN_SIZE; row += 1)
    for (let column = 0; column < TERRAIN_SIZE; column += 1) {
      const value =
        (relief
          ? heightAt(
              (x + (column + 0.5) / TERRAIN_SIZE) / world,
              (y + (row + 0.5) / TERRAIN_SIZE) / world,
            )
          : 0) + 32768;
      const offset = (row * TERRAIN_SIZE + column) * 3;
      pixels[offset] = Math.floor(value / 256);
      pixels[offset + 1] = Math.floor(value) % 256;
      pixels[offset + 2] = Math.floor((value - Math.floor(value)) * 256);
    }
  return sharp(pixels, {
    raw: { width: TERRAIN_SIZE, height: TERRAIN_SIZE, channels: 3 },
  })
    .png()
    .toBuffer();
};

export const elevationTile = (
  z: number,
  y: number,
  heightAt: (lat: number) => number,
) => {
  const size = 256;
  const pixels = Buffer.alloc(size * size * 3);
  for (let row = 0; row < size; row++) {
    const mercator = Math.PI * (1 - (2 * (y + (row + 0.5) / size)) / 2 ** z);
    const lat = (Math.atan(Math.sinh(mercator)) * 180) / Math.PI;
    const value = Math.round((heightAt(lat) + 10_000) * 10);
    const color = Buffer.from([value >> 16, value >> 8, value]);
    pixels.fill(color, row * size * 3, (row + 1) * size * 3);
  }
  return sharp(pixels, { raw: { width: size, height: size, channels: 3 } })
    .png()
    .toBuffer();
};

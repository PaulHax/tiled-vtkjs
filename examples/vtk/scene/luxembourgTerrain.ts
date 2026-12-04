/// <reference types="vite/client" />

import terrainData from "./luxembourgTerrain.bin?url&inline";
import { createMeasuredGridSampler } from "./measuredElevationGrid";
import { LUXEMBOURG_CITY } from "./pointPlaces";

const radians = Math.PI / 180;
let grid: DataView | undefined;

export const sampleLuxembourgTerrain = createMeasuredGridSampler({
  bounds: {
    west: 5.78126784 * radians,
    south: 49.79993822 * radians,
    east: 5.85326784 * radians,
    north: 49.84153822 * radians,
  },
  columns: 361,
  rows: 321,
  featherCells: 48,
  readHeight(index) {
    grid ??= new DataView(
      Uint8Array.from(atob(terrainData.split(",")[1]!), (char) =>
        char.charCodeAt(0),
      ).buffer,
    );
    return grid.getUint16(2 * index, true) / 10;
  },
  toEllipsoidalHeight(height) {
    return LUXEMBOURG_CITY.origin[2] + height * LUXEMBOURG_CITY.scale;
  },
});

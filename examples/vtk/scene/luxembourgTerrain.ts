/// <reference types="vite/client" />

import terrainData from "./luxembourgTerrain.bin?url";
import { createMeasuredGridSampler } from "./measuredElevationGrid";
import { LUXEMBOURG_CITY } from "./pointPlaces";

const radians = Math.PI / 180;
export const loadLuxembourgTerrain = async () => {
  const response = await fetch(terrainData);
  if (!response.ok)
    throw new Error(
      "Luxembourg elevation grid returned HTTP " + response.status,
    );
  const grid = new DataView(await response.arrayBuffer());
  return createMeasuredGridSampler({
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
      return grid.getUint16(2 * index, true) / 10;
    },
    toEllipsoidalHeight(height) {
      return LUXEMBOURG_CITY.origin[2] + height * LUXEMBOURG_CITY.scale;
    },
  });
};

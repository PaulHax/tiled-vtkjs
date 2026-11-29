import type { GeodeticRectangle } from "../../../src/core/webMercator";

type MeasuredElevationGrid = {
  /** Geographic coordinates of the outermost samples, in radians. */
  readonly bounds: GeodeticRectangle;
  readonly columns: number;
  readonly rows: number;
  readonly featherCells: number;
  /** Read one sample in row-major order from the southwest corner. */
  readonly readHeight: (index: number) => number;
  readonly toEllipsoidalHeight: (
    height: number,
    longitude: number,
    latitude: number,
  ) => number;
};

export const createMeasuredGridSampler = ({
  bounds: { west, south, east, north },
  columns,
  rows,
  featherCells,
  readHeight,
  toEllipsoidalHeight,
}: MeasuredElevationGrid) => {
  const width = columns - 1;
  const length = rows - 1;
  return (longitude: number, latitude: number) => {
    const x = ((longitude - west) / (east - west)) * width;
    const y = ((latitude - south) / (north - south)) * length;
    const edge = Math.min(x, y, width - x, length - y);
    if (!(edge >= 0) || (edge === 0 && featherCells > 0)) return undefined;

    const column = Math.min(width - 1, Math.floor(x));
    const row = Math.min(length - 1, Math.floor(y));
    const fx = x - column;
    const fy = y - row;
    const i = row * columns + column;
    const j = i + columns;
    const lower = readHeight(i) * (1 - fx) + readHeight(i + 1) * fx;
    const upper = readHeight(j) * (1 - fx) + readHeight(j + 1) * fx;
    const height = toEllipsoidalHeight(
      lower * (1 - fy) + upper * fy,
      longitude,
      latitude,
    );
    if (!Number.isFinite(height)) return undefined;

    // Smooth the transition where this grid meets the surrounding surface.
    const t = featherCells > 0 ? Math.min(1, edge / featherCells) : 1;
    return { height, weight: t * t * (3 - 2 * t) };
  };
};

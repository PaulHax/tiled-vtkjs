/**
 * Spatial index based on GridIndex in src/symbol/grid_index.ts.
 * MapLibre GL JS 6.19.0, Copyright (c) 2023, MapLibre contributors.
 * Includes Mapbox GL JS v1.13, Copyright (c) 2020, Mapbox.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

/** Only never blocks cooperative overlap. */
export type OverlapMode = "never" | "always" | "cooperative";

export const COLLISION_CELL_SIZE = 25;

/** Edge tolerance in pixels. */
const EPSILON = 1e-6;

const overlapAllowed = (first: OverlapMode, second: OverlapMode) =>
  first === "always" || (first !== "never" && second !== "never");

/** Screen rectangles collide even along a shared edge. */
export const createCollisionGrid = (
  boxWidth: number,
  boxHeight: number,
  cellWidth = COLLISION_CELL_SIZE,
) => {
  const columns = Math.ceil(boxWidth / cellWidth);
  const rows = Math.ceil(boxHeight / cellWidth);
  const xScale = columns / boxWidth;
  const yScale = rows / boxHeight;
  const cells: number[][] = Array.from({ length: columns * rows }, () => []);
  const rectangles: number[] = [];
  const overlapModes: OverlapMode[] = [];
  /** Spanning boxes need only one test per query. */
  const lastVisit: number[] = [];
  let queryId = 0;

  const cellX = (pixelX: number) =>
    Math.max(0, Math.min(columns - 1, Math.floor(pixelX * xScale)));
  const cellY = (pixelY: number) =>
    Math.max(0, Math.min(rows - 1, Math.floor(pixelY * yScale)));

  return {
    insert(
      boxX1: number,
      boxY1: number,
      boxX2: number,
      boxY2: number,
      variant: OverlapMode,
    ): void {
      const identifier = overlapModes.length;
      overlapModes.push(variant);
      rectangles.push(boxX1, boxY1, boxX2, boxY2);
      lastVisit.push(0);
      for (
        let cellColumn = cellX(boxX1);
        cellColumn <= cellX(boxX2);
        cellColumn++
      )
        for (let cellRow = cellY(boxY1); cellRow <= cellY(boxY2); cellRow++)
          cells[columns * cellRow + cellColumn]!.push(identifier);
    },
    hitTest(
      boxX1: number,
      boxY1: number,
      boxX2: number,
      boxY2: number,
      variant: OverlapMode,
    ): boolean {
      if (boxX2 < 0 || boxX1 > boxWidth || boxY2 < 0 || boxY1 > boxHeight)
        return false;
      if (boxX1 <= 0 && boxY1 <= 0 && boxWidth <= boxX2 && boxHeight <= boxY2)
        return true;
      queryId++;
      const lastX = cellX(boxX2 + EPSILON);
      const firstY = cellY(boxY1 - EPSILON);
      const lastY = cellY(boxY2 + EPSILON);
      for (let x = cellX(boxX1 - EPSILON); x <= lastX; x++)
        for (let y = firstY; y <= lastY; y++)
          for (const id of cells[columns * y + x]!) {
            if (lastVisit[id] === queryId) continue;
            lastVisit[id] = queryId;
            const offset = 4 * id;
            if (
              boxX1 <= rectangles[offset + 2]! + EPSILON &&
              boxY1 <= rectangles[offset + 3]! + EPSILON &&
              boxX2 >= rectangles[offset]! - EPSILON &&
              boxY2 >= rectangles[offset + 1]! - EPSILON &&
              !overlapAllowed(variant, overlapModes[id]!)
            )
              return true;
          }
      return false;
    },
    size: (): number => overlapModes.length,
  };
};

export type CollisionGrid = ReturnType<typeof createCollisionGrid>;

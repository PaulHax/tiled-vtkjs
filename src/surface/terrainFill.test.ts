import { it, expect } from "vitest";
import { fillGrid } from "./terrainFill";

it.each([false, true])(
  "interpolates between opposing edges with one open side (transposed %s)",
  (transposed) => {
    const index = (x: number, y: number) =>
      transposed ? x * 17 + y : y * 17 + x;
    const grid = new Float64Array(289).fill(NaN);
    for (let i = 0; i < 17; i++) {
      grid[index(0, i)] = 500;
      grid[index(i, 0)] = 500 + 30 * i;
      grid[index(i, 16)] = 500 - 30 * i;
    }
    fillGrid(grid, 17);
    for (let y = 0; y < 17; y++)
      for (let x = 0; x < 17; x++)
        expect(grid[index(x, y)]).toBe(500 + 30 * x * (1 - y / 8));
  },
);
it("blends crossing estimates and preserves measurements", () => {
  const grid = Float64Array.of(0, 1, 2, 3, NaN, 5, 6, 11, 8);
  fillGrid(grid, 3);
  expect([...grid]).toEqual([0, 1, 2, 3, 5, 5, 6, 11, 8]);
});
it("requires at least one seed and can extend an isolated measurement", () => {
  const grid = new Float64Array(25).fill(NaN);
  fillGrid(grid, 5);
  expect(grid.every(Number.isNaN)).toBe(true);
  grid[12] = 100;
  fillGrid(grid, 5);
  expect(grid.every((h) => h === 100)).toBe(true);
});

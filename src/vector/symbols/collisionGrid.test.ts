import { describe, expect, it } from "vitest";

import { createCollisionGrid, type OverlapMode } from "./collisionGrid";

const MAPLIBRE_ROOT = "../../../node_modules/maplibre-gl/src/";
const { GridIndex } = (await import(
  /* @vite-ignore */ MAPLIBRE_ROOT + "symbol/grid_index.ts"
)) as {
  GridIndex: new (
    boxWidth: number,
    boxHeight: number,
    cellWidth: number,
  ) => {
    insert(
      keyName: { overlapMode: OverlapMode },
      boxX1: number,
      boxY1: number,
      boxX2: number,
      boxY2: number,
    ): void;
    hitTest(
      boxX1: number,
      boxY1: number,
      boxX2: number,
      boxY2: number,
      overlapMode: OverlapMode,
    ): boolean;
  };
};

const sequence = (randomSeed: number) => () => {
  randomSeed = (randomSeed * 1664525 + 1013904223) % 4294967296;
  return randomSeed / 4294967296;
};

const OVERLAP_MODES: readonly OverlapMode[] = [
  "never",
  "always",
  "cooperative",
];

describe("createCollisionGrid", () => {
  it("detects contact at box edges", () => {
    const cellGrid = createCollisionGrid(200, 100);
    cellGrid.insert(10, 10, 40, 30, "never");
    expect(cellGrid.hitTest(30, 20, 60, 50, "never")).toBe(true);
    expect(cellGrid.hitTest(40, 30, 60, 50, "never")).toBe(true);
    expect(cellGrid.hitTest(41, 31, 60, 50, "never")).toBe(false);
  });

  it("uses one tolerance across adjacent cells", () => {
    const grid = createCollisionGrid(100, 100, 25);
    grid.insert(10, 10, 25 - 5e-7, 25 - 5e-7, "never");
    expect(grid.hitTest(25, 25, 30, 30, "never")).toBe(true);
    expect(grid.hitTest(25.001, 25, 30, 30, "never")).toBe(false);
  });

  it("applies MapLibre overlap modes", () => {
    const cellGrid = createCollisionGrid(200, 100);
    cellGrid.insert(10, 10, 40, 30, "cooperative");
    expect(cellGrid.hitTest(20, 20, 30, 25, "cooperative")).toBe(false);
    expect(cellGrid.hitTest(20, 20, 30, 25, "never")).toBe(true);
    expect(cellGrid.hitTest(20, 20, 30, 25, "always")).toBe(false);
    cellGrid.insert(100, 10, 140, 30, "never");
    expect(cellGrid.hitTest(110, 20, 120, 25, "cooperative")).toBe(true);
    expect(cellGrid.hitTest(110, 20, 120, 25, "always")).toBe(false);
  });

  it("skips offscreen boxes and detects grid coverage", () => {
    const cellGrid = createCollisionGrid(200, 100);
    expect(cellGrid.hitTest(-50, -50, -10, -10, "never")).toBe(false);
    expect(cellGrid.hitTest(-10, -10, 300, 300, "never")).toBe(true);
  });

  it("reproduces GridIndex results for a fixed seed", () => {
    const nextRandom = sequence(7);
    const rect = () => {
      const boxX = nextRandom() * 900 - 50;
      const boxY = nextRandom() * 700 - 50;
      return [
        boxX,
        boxY,
        boxX + nextRandom() * 120,
        boxY + nextRandom() * 40,
      ] as const;
    };
    for (const cellWidth of [25, 60]) {
      const gridUnderTest = createCollisionGrid(800, 600, cellWidth);
      const referenceGrid = new GridIndex(800, 600, cellWidth);
      const choices: boolean[] = [];
      for (let step = 0; step < 2000; step++) {
        const [x1, y1, x2, y2] = rect();
        const variant = OVERLAP_MODES[Math.floor(nextRandom() * 3)]!;
        const expected = referenceGrid.hitTest(x1, y1, x2, y2, variant);
        expect(gridUnderTest.hitTest(x1, y1, x2, y2, variant)).toBe(expected);
        choices.push(expected);
        if (!expected) {
          gridUnderTest.insert(x1, y1, x2, y2, variant);
          referenceGrid.insert({ overlapMode: variant }, x1, y1, x2, y2);
        }
      }
      expect(choices.filter(Boolean).length).toBeGreaterThan(100);
      expect(gridUnderTest.size()).toBeGreaterThan(100);
    }
  });
});

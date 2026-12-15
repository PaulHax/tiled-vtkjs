import { describe, expect, it } from "vitest";

import { nominalTileCssPixels } from "./surfaceCut";

const vector = {
  tileSize: 512,
  texelUnits: "device",
  maxZoom: 22,
} as const;
const satelliteMap = { tileSize: 256, maxZoom: 14 } as const;
const localMap = {
  tileSize: 256,
  maxZoom: 19,
  coverage: {
    west: 0,
    east: (10 * Math.PI) / 180,
    south: (40 * Math.PI) / 180,
    north: (50 * Math.PI) / 180,
  },
} as const;
const insideRegion = { z: 12, x: 2100, y: 1450 };
const outsideRegion = { z: 12, x: 1000, y: 1450 };

describe("Imagery sizing in CSS pixels", () => {
  it("uses the geometric mean of the split thresholds", () => {
    expect(nominalTileCssPixels([vector], insideRegion, 1, vector)).toBeCloseTo(
      512 / Math.SQRT2,
      9,
    );
    expect(nominalTileCssPixels([vector], insideRegion, 3, vector)).toBeCloseTo(
      256 / Math.SQRT2,
      9,
    );
    expect(
      nominalTileCssPixels([], insideRegion, 1, {
        tileSize: 512,
        targetTexelSize: 2,
      }),
    ).toBeCloseTo(1024 / Math.SQRT2, 9);
  });

  it("ignores exhausted layers when splitting a tile", () => {
    const sourceList = [satelliteMap, localMap, vector];
    expect(
      nominalTileCssPixels(sourceList, insideRegion, 1, vector),
    ).toBeCloseTo(256 / Math.SQRT2, 9);
    expect(
      nominalTileCssPixels(sourceList, outsideRegion, 1, vector),
    ).toBeCloseTo(256 / Math.SQRT2, 9);
    // The parent may split on a layer that cannot subdivide here.
    const finest = { z: 14, x: 8400, y: 5800 };
    expect(
      nominalTileCssPixels([satelliteMap, vector], finest, 1, vector),
    ).toBeCloseTo(256, 9);
    const finer = { z: 15, x: 16800, y: 11600 };
    expect(
      nominalTileCssPixels([satelliteMap, vector], finer, 1, vector),
    ).toBeCloseTo(512 / Math.SQRT2, 9);
    const finestOutsideRegion = { z: 15, x: 4000, y: 11600 };
    expect(
      nominalTileCssPixels(sourceList, finestOutsideRegion, 1, vector),
    ).toBeCloseTo(512 / Math.SQRT2, 9);
  });
});

import Point from "@mapbox/point-geometry";
import { describe, expect, it } from "vitest";

import { poleOfInaccessibility } from "./polylabel";

const MAPLIBRE_ROOT = "../../../node_modules/maplibre-gl/src/";
const { findPoleOfInaccessibility } = (await import(
  /* @vite-ignore */ MAPLIBRE_ROOT + "util/find_pole_of_inaccessibility.ts"
)) as {
  findPoleOfInaccessibility: (
    contours: Point[][],
    precision: number,
  ) => { x: number; y: number };
};

type PolygonRings = readonly (readonly (readonly [number, number])[])[];

const actual = (polygon: PolygonRings, precision: number) =>
  poleOfInaccessibility(
    polygon.map((contour) => ({
      coordinates: contour.flat(),
      first: 0,
      end: contour.length,
    })),
    precision,
  );

const square = (x: number, y: number, dimension: number) =>
  [
    [x, y],
    [x + dimension, y],
    [x + dimension, y + dimension],
    [x, y + dimension],
    [x, y],
  ] as const;

const shapes: [string, PolygonRings][] = [
  ["a square", [square(0, 0, 1000)]],
  [
    "an L shape",
    [
      [
        [0, 0],
        [3000, 0],
        [3000, 600],
        [600, 600],
        [600, 4000],
        [0, 4000],
        [0, 0],
      ],
    ],
  ],
  [
    "a square with a hole",
    [square(0, 0, 4000), [...square(1500, 1500, 1200)].reverse()],
  ],
  [
    "a thin sliver",
    [
      [
        [0, 0],
        [5000, 30],
        [5000, 60],
        [0, 0],
      ],
    ],
  ],
  [
    "a degenerate line",
    [
      [
        [10, 10],
        [500, 10],
        [10, 10],
      ],
    ],
  ],
];

describe("poleOfInaccessibility", () => {
  it.each(shapes)("locates the label in %s like MapLibre", (_, polygon) => {
    for (const precision of [1, 16]) {
      const expectedValue = findPoleOfInaccessibility(
        polygon.map((contour) => contour.map(([x, y]) => new Point(x, y))),
        precision,
      );
      expect(actual(polygon, precision)).toEqual({
        x: expectedValue.x,
        y: expectedValue.y,
      });
    }
  });

  it("places text outside the center hole", () => {
    const pole = actual(
      [square(0, 0, 4000), [...square(1000, 1000, 2000)].reverse()],
      1,
    );
    const insideHole =
      pole.x > 1000 && pole.x < 3000 && pole.y > 1000 && pole.y < 3000;
    expect(insideHole).toBe(false);
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  VectorTile as OracleTile,
  classifyRings as oracleClassify,
} from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { describe, expect, it } from "vitest";

import Point from "@mapbox/point-geometry";
import {
  classifyRings,
  clipLine,
  partArea,
  signedArea,
  type ClippedLines,
} from "./rings";
import { GeometryType, decodeVectorTile } from "./vectorTile";

const samples = resolve(import.meta.dirname, "../../../test/fixtures/vector");
const readFixture = (name: string) =>
  new Uint8Array(readFileSync(resolve(samples, name)));

describe("signedArea", () => {
  it("counts clockwise screen rings as positive", () => {
    const cw = [0, 0, 10, 0, 10, 4, 0, 4];
    expect(signedArea(cw, 0, 4)).toBe(40);
    const ccw = [0, 0, 0, 4, 10, 4, 10, 0];
    expect(signedArea(ccw, 0, 4)).toBe(-40);
  });

  it("includes the final edge of an open ring", () => {
    const isClosed = [0, 0, 6, 0, 0, 3, 0, 0];
    expect(signedArea(isClosed, 0, 4)).toBe(9);
    expect(signedArea(isClosed, 0, 3)).toBe(9);
  });

  it("measures only the requested point range", () => {
    const points = [99, 99, 0, 0, 2, 0, 2, 2, 0, 2, 99, 99];
    expect(signedArea(points, 1, 5)).toBe(4);
  });

  it("finds no area on a straight line", () => {
    expect(signedArea([0, 0, 5, 0, 9, 0], 0, 3)).toBe(0);
  });

  it("measures area in normalized tile units", () => {
    const water = decodeVectorTile(readFixture("omt-z14.mvt")).layers.get(
      "water",
    )!;
    const outer = water.featureParts[0]!;
    expect(partArea(water, outer)).toBe(1464 * 2 * 4224 * 2);
    expect(partArea(water, outer + 1)).toBe(-(800 * 800));
  });
});

describe("classifyRings", () => {
  it.each(["omt-z14.mvt", "omt-z0.mvt", "edge-cases.mvt"])(
    "groups %s like @mapbox/vector-tile",
    (fieldName) => {
      const bytes = readFixture(fieldName);
      const reference = new OracleTile(new PbfReader(bytes));
      const mapTile = decodeVectorTile(bytes);
      let shapes = 0;
      for (const mapLayer of mapTile.layers.values()) {
        for (let mapFeature = 0; mapFeature < mapLayer.length; mapFeature++) {
          if (mapLayer.types[mapFeature] !== GeometryType.Polygon) continue;
          const contours =
            reference.layers[mapLayer.name]!.feature(mapFeature).loadGeometry();
          const expectedValue = oracleClassify(contours).map((shape) =>
            shape.map(
              (contour) =>
                mapLayer.featureParts[mapFeature]! + contours.indexOf(contour),
            ),
          );
          expect(classifyRings(mapLayer, mapFeature)).toEqual(expectedValue);
          shapes += expectedValue.length;
        }
      }
      expect(shapes).toBeGreaterThan(0);
    },
  );

  it("takes winding from the first nondegenerate ring", () => {
    const values = decodeVectorTile(readFixture("edge-cases.mvt")).layers.get(
      "values",
    )!;
    const firstItem = values.featureParts[3]!;
    expect(classifyRings(values, 3)).toEqual([
      [firstItem, firstItem + 1],
      [firstItem + 3, firstItem + 4, firstItem + 5],
    ]);
  });

  it("keeps holes with their exterior", () => {
    const water = decodeVectorTile(readFixture("omt-z14.mvt")).layers.get(
      "water",
    )!;
    const firstItem = water.featureParts[1]!;
    expect(classifyRings(water, 1)).toEqual([
      [firstItem, firstItem + 1],
      [firstItem + 2],
    ]);
  });
});

const MAPLIBRE_ROOT = "../../../node_modules/maplibre-gl/src/";
const { clipLine: mapLibreClip } = (await import(
  /* @vite-ignore */ MAPLIBRE_ROOT + "symbol/clip_line.ts"
)) as {
  clipLine: (
    paths: Point[][],
    localX1: number,
    localY1: number,
    localX2: number,
    localY2: number,
  ) => { x: number; y: number }[][];
};

describe("clipLine", () => {
  const clip = (paths: readonly (readonly [number, number])[][]) => {
    const clipped: ClippedLines = { points: [], parts: [] };
    for (const pathLine of paths)
      clipLine(pathLine.flat(), 0, pathLine.length, 0, 0, 8192, 8192, clipped);
    clipped.parts.push(clipped.points.length / 2);
    return clipped.parts.slice(0, -1).map((start, part) => {
      const vertices: number[][] = [];
      for (let point = start; point < clipped.parts[part + 1]!; point++)
        vertices.push([
          clipped.points[2 * point]!,
          clipped.points[2 * point + 1]!,
        ]);
      return vertices;
    });
  };
  const reference = (lines: readonly (readonly [number, number])[][]) =>
    mapLibreClip(
      lines.map((pathLine) => pathLine.map(([x, y]) => new Point(x, y))),
      0,
      0,
      8192,
      8192,
    ).map((pathLine) => pathLine.map(({ x, y }) => [x, y]));

  const examples: [string, (readonly [number, number])[][]][] = [
    [
      "inside",
      [
        [
          [100, 100],
          [4000, 5000],
          [8000, 200],
        ],
      ],
    ],
    [
      "all four boundaries",
      [
        [
          [-300, 4000],
          [4000, -500],
          [8500, 4000],
          [4000, 8700],
          [-300, 4100],
        ],
      ],
    ],
    [
      "exit and reentry",
      [
        [
          [1000, 1000],
          [1000, -1000],
          [3000, -1000],
          [3000, 1000],
          [5000, 1000],
        ],
      ],
    ],
    [
      "entirely outside",
      [
        [
          [-100, -100],
          [-50, 9000],
        ],
      ],
    ],
    [
      "opposite edges",
      [
        [
          [8192, 0],
          [8192, 8192],
          [0, 8192],
        ],
      ],
    ],
    [
      "fractional intersections on two lines",
      [
        [
          [-7, 3],
          [8199, 8191],
        ],
        [
          [10, 10],
          [-13, 8000],
          [20, 8190],
        ],
      ],
    ],
  ];

  it.each(examples)("clips %s like MapLibre", (_, lines) => {
    expect(clip(lines)).toEqual(reference(lines));
  });

  it("cuts crossing segments at the tile edges", () => {
    expect(
      clip([
        [
          [-1000, 1000],
          [9192, 1000],
        ],
      ]),
    ).toEqual([
      [
        [0, 1000],
        [8192, 1000],
      ],
    ]);
  });
});

import Point from "@mapbox/point-geometry";
import { describe, expect, it } from "vitest";

import {
  checkMaxAngle,
  getAnchors,
  getCenterAnchor,
  labelNeedsFlip,
  lineLength,
  placeAlongLine,
  type Anchor,
  type LineAnchorOptions,
} from "./lineAnchors";

const MAPLIBRE_ROOT = "../../../node_modules/maplibre-gl/src/";
const [
  { getAnchors: mapLibreAnchors, getCenterAnchor: mapLibreCenter },
  { checkMaxAngle: mapLibreCheck },
  { Anchor: MapLibreAnchor },
] = (await Promise.all([
  import(/* @vite-ignore */ MAPLIBRE_ROOT + "symbol/get_anchors.ts"),
  import(/* @vite-ignore */ MAPLIBRE_ROOT + "symbol/check_max_angle.ts"),
  import(/* @vite-ignore */ MAPLIBRE_ROOT + "symbol/anchor.ts"),
])) as [
  {
    getAnchors: (...params: unknown[]) => ReferenceAnchor[];
    getCenterAnchor: (...params: unknown[]) => ReferenceAnchor | undefined;
  },
  { checkMaxAngle: (...params: unknown[]) => boolean },
  {
    Anchor: new (
      localX: number,
      localY: number,
      angle: number,
      segment?: number,
    ) => unknown;
  },
];

type ReferenceAnchor = {
  x: number;
  y: number;
  angle: number;
  segment: number;
};

const TILE_EXTENT = 8192;
type Polyline = readonly (readonly [number, number])[];

const points = (pathLine: Polyline) =>
  pathLine.map(([x, y]) => new Point(x, y));

const config = (overrides: Partial<LineAnchorOptions>): LineAnchorOptions => ({
  spacing: 250 * 16,
  maxAngle: (45 / 180) * Math.PI,
  textWidth: 120,
  glyphSize: 24,
  boxScale: 16 * (12 / 24),
  overscaling: 1,
  extent: TILE_EXTENT,
  ...overrides,
});

const referenceAnchors = (line: Polyline, settings: LineAnchorOptions) =>
  mapLibreAnchors(
    points(line),
    settings.spacing,
    settings.maxAngle,
    settings.textWidth === undefined
      ? undefined
      : { left: 0, right: settings.textWidth },
    settings.iconWidth === undefined
      ? undefined
      : { left: 0, right: settings.iconWidth },
    settings.glyphSize,
    settings.boxScale,
    settings.overscaling,
    settings.extent,
  ).map(({ x: localX, y: localY, angle, segment }) => ({
    x: localX,
    y: localY,
    angle,
    segment,
  }));

const actual = (line: Polyline, settings: LineAnchorOptions) =>
  getAnchors(line.flat(), 0, line.length, settings);

const straight: Polyline = [
  [0, 4000],
  [8192, 4100],
];
const zigzag: Polyline = Array.from({ length: 30 }, (_, itemIndex) => [
  300 + itemIndex * 250,
  3000 + (itemIndex % 2) * 400,
]);
const bent: Polyline = [
  [500, 500],
  [3000, 600],
  [3200, 2600],
  [6000, 2800],
  [6100, 7000],
];
const sharp: Polyline = [
  [1000, 1000],
  [5000, 1100],
  [1200, 1300],
  [5200, 1500],
];
const short: Polyline = [
  [4000, 4000],
  [4300, 4050],
];
const outOfBounds: Polyline = [
  [-500, 2000],
  [4000, 2000],
  [9000, 2400],
];

const paths: [string, Polyline][] = [
  ["straight", straight],
  ["zigzag", zigzag],
  ["bent", bent],
  ["sharp", sharp],
  ["short", short],
  ["leaving the tile", outOfBounds],
];

describe("getAnchors", () => {
  it.each(paths)("spaces anchors on %s like MapLibre", (_, line) => {
    for (const overrides of [
      {},
      { spacing: 100 * 16 },
      { textWidth: undefined, iconWidth: 30 },
      { textWidth: 400 },
      { overscaling: 4, boxScale: 4 * 0.5, spacing: 250 * 4 },
      { maxAngle: Math.PI / 12 },
    ] as Partial<LineAnchorOptions>[]) {
      const settings = config(overrides);
      expect(actual(line, settings)).toEqual(referenceAnchors(line, settings));
    }
  });

  it("uses a fixed interval on straight lines", () => {
    const pathLine: Polyline = [
      [0, 1000],
      [8000, 1000],
    ];
    const anchors = actual(pathLine, config({ spacing: 2000, textWidth: 40 }));
    expect(anchors.map(({ x: localX }) => localX)).toEqual([
      1000, 3000, 5000, 7000,
    ]);
    expect(
      anchors.every(
        ({ y: localY, segment }) => localY === 1000 && segment === 0,
      ),
    ).toBe(true);
  });

  it("excludes anchors that span sharp bends", () => {
    const wiggly: Polyline = Array.from({ length: 40 }, (_, itemIndex) => [
      200 + itemIndex * 100,
      2000 + (itemIndex % 2) * 100,
    ]);
    expect(actual(wiggly, config({}))).toEqual([]);
    expect(actual(wiggly, config({ maxAngle: 2 * Math.PI }))).not.toEqual([]);
  });

  it("centers one label on a short independent path", () => {
    const pathLine: Polyline = [
      [1000, 1000],
      [2000, 1000],
    ];
    expect(actual(pathLine, config({ spacing: 8000, textWidth: 100 }))).toEqual(
      [{ x: 1500, y: 1000, angle: 0, segment: 0 }],
    );
  });
});

describe("getCenterAnchor", () => {
  it.each(paths)("centers on %s like MapLibre", (_, line) => {
    const settings = config({});
    const expectedValue = mapLibreCenter(
      points(line),
      settings.maxAngle,
      { left: 0, right: settings.textWidth },
      undefined,
      settings.glyphSize,
      settings.boxScale,
    );
    expect(getCenterAnchor(line.flat(), 0, line.length, settings)).toEqual(
      expectedValue && {
        x: expectedValue.x,
        y: expectedValue.y,
        angle: expectedValue.angle,
        segment: expectedValue.segment,
      },
    );
  });
});

describe("checkMaxAngle", () => {
  it.each(paths)("checks curvature on %s like MapLibre", (_, pathLine) => {
    const length = lineLength(pathLine.flat(), 0, pathLine.length);
    for (let segment = 0; segment < pathLine.length - 1; segment++) {
      const [ax, ay] = pathLine[segment]!;
      const [bx, by] = pathLine[segment + 1]!;
      const anchorPoint: Anchor = {
        x: Math.round((ax + bx) / 2),
        y: Math.round((ay + by) / 2),
        angle: Math.atan2(by - ay, bx - ax),
        segment,
      };
      for (const textLength of [0, 500, 2000, length])
        for (const maxAngle of [Math.PI / 8, Math.PI / 2])
          expect(
            checkMaxAngle(
              pathLine.flat(),
              0,
              pathLine.length,
              anchorPoint,
              textLength,
              300,
              maxAngle,
            ),
          ).toBe(
            mapLibreCheck(
              points(pathLine),
              new MapLibreAnchor(
                anchorPoint.x,
                anchorPoint.y,
                anchorPoint.angle,
                segment,
              ),
              textLength,
              300,
              maxAngle,
            ),
          );
    }
  });
});

describe("placeAlongLine", () => {
  const pathLine: Polyline = [
    [0, 0],
    [100, 0],
    [100, 100],
  ];
  const anchorPoint: Anchor = { x: 50, y: 0, angle: 0, segment: 0 };
  const lookup = (cursor: number, flip = false) =>
    placeAlongLine(
      pathLine.flat(),
      0,
      pathLine.length,
      anchorPoint,
      cursor,
      flip,
    );

  const loading = (location: { angle: number } | undefined) => [
    Math.round(Math.cos(location!.angle) * 1e9) / 1e9 + 0,
    Math.round(Math.sin(location!.angle) * 1e9) / 1e9 + 0,
  ];

  it("walks both directions from the anchor", () => {
    expect(lookup(20)).toMatchObject({ x: 70, y: 0 });
    expect(loading(lookup(20))).toEqual([1, 0]);
    expect(lookup(-20)).toMatchObject({ x: 30, y: 0 });
    expect(loading(lookup(-20))).toEqual([1, 0]);
    expect(lookup(80)).toMatchObject({ x: 100, y: 30 });
    expect(loading(lookup(80))).toEqual([0, 1]);
  });

  it("turns flipped glyphs 180 degrees and walks backward", () => {
    expect(lookup(20, true)).toMatchObject({ x: 30, y: 0 });
    expect(loading(lookup(20, true))).toEqual([-1, 0]);
    expect(lookup(-20, true)).toMatchObject({ x: 70, y: 0 });
    expect(loading(lookup(-20, true))).toEqual([-1, 0]);
  });

  it("stays within the path", () => {
    expect(lookup(-60)).toBeUndefined();
    expect(lookup(160)).toBeUndefined();
  });
});

describe("labelNeedsFlip", () => {
  it("flips segments that run left on screen", () => {
    expect(labelNeedsFlip(100, 10)).toBe(true);
    expect(labelNeedsFlip(10, 100)).toBe(false);
  });
});

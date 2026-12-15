import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import type { TileId } from "../../core/webMercator";
import {
  compileStyleLayers,
  type StyleSpecification,
} from "../style/compileStyle";
import { buildVectorTileData } from "../tile/buildVectorTile";
import type { SymbolFeature, VectorTileData } from "../tile/vectorTileData";
import {
  QUAD_STRIDE,
  commitPlacement,
  createLayoutCache,
  opacityAt,
  placeSymbols,
  type GlyphAvailability,
  type LabelTile,
  type PlacementInput,
  type PlacementResult,
  type PlacementStep,
} from "./placement";

const FONT_STACK = "Test Regular";

/** Test glyphs advance 16 px. Cyrillic glyphs arrive separately. */
const fontGlyph = (_: string, charCode: number): GlyphAvailability =>
  charCode >= 0x400 && charCode < 0x500
    ? "pending"
    : charCode === 32
      ? { width: 0, height: 0, left: 0, top: -7, advance: 6 }
      : { width: 14, height: 17, left: 1, top: -7, advance: 16 };

const labelStyle = (
  mapLayers: readonly Record<string, unknown>[],
): StyleSpecification =>
  ({
    version: 8,
    sources: {
      s: { type: "vector", tiles: ["https://example.invalid/{z}/{x}/{y}"] },
    },
    layers: mapLayers.map((mapLayer, layerIndex) => ({
      id: "l" + layerIndex,
      type: "symbol",
      source: "s",
      "source-layer": "labels",
      ...mapLayer,
      layout: {
        "text-field": ["get", "name"],
        "text-font": [FONT_STACK],
        ...(mapLayer.layout as object),
      },
    })),
  }) as StyleSpecification;

type TextLabel = Readonly<{
  layer: number;
  text?: string;
  at?: readonly [number, number];
  line?: readonly (readonly [number, number])[];
  sortKey?: number;
  properties?: Record<string, string | number | boolean>;
}>;

const makeTile = (
  tile: TileId,
  labels: readonly TextLabel[],
): VectorTileData => {
  const coords: number[] = [];
  const pieces: number[] = [];
  const mapSymbols: SymbolFeature[] = labels.map((caption, mapFeature) => {
    const pointFirst = coords.length / 2;
    if (caption.at) coords.push(...caption.at);
    const pointCount = coords.length / 2 - pointFirst;
    const firstPart = pieces.length;
    if (caption.line) {
      pieces.push(coords.length / 2);
      for (const position of caption.line) coords.push(...position);
      pieces.push(coords.length / 2);
    }
    return {
      layer: caption.layer,
      feature: mapFeature,
      type: caption.line ? "line" : "point",
      pointFirst,
      pointCount,
      firstPart,
      partCount: caption.line ? 1 : 0,
      ...(caption.text !== undefined
        ? { text: caption.text, fontStack: FONT_STACK }
        : {}),
      ...(caption.sortKey !== undefined ? { sortKey: caption.sortKey } : {}),
      properties: caption.properties ?? {},
    };
  });
  return {
    tile,
    fillVertices: new Int16Array(0),
    lineVertices: new ArrayBuffer(0),
    fillIndices: new Uint32Array(0),
    lineIndices: new Uint32Array(0),
    fills: [],
    lines: [],
    symbols: mapSymbols,
    symbolCoordinates: Int32Array.from(coords),
    symbolParts: Uint32Array.from(pieces),
    glyphs: [],
  };
};

const VIEW_SIZE = { width: 800, height: 600 } as const;

/** Use (cx, cy) as the world pixel at viewport center. */
const viewCamera =
  (zoomLevel: number, cx: number, cy: number): PlacementInput["project"] =>
  (mapTile, tileX, tileY) => {
    const scale = (512 * 2 ** zoomLevel) / (8192 * 2 ** mapTile.z);
    return {
      x: (mapTile.x * 8192 + tileX) * scale - cx + VIEW_SIZE.width / 2,
      y: (mapTile.y * 8192 + tileY) * scale - cy + VIEW_SIZE.height / 2,
      zoom: zoomLevel,
    };
  };

const DETAIL_TILE: TileId = { z: 14, x: 100, y: 200 };
const worldPosition = (x: number, y: number) =>
  [100 * 512 + x / 16, 200 * 512 + y / 16] as const;
/** Zoom 14 maps 16 tile units to one CSS pixel at the center. */
const projectZ14 = viewCamera(14, ...worldPosition(4096, 4096));

const placeLabel = (
  sourceData: Partial<PlacementInput> & {
    readonly tiles: readonly LabelTile[];
    readonly layers: PlacementInput["layers"];
  },
  pause: () => boolean = () => false,
): PlacementResult => {
  let step: PlacementStep = placeSymbols(
    {
      glyph: fontGlyph,
      icon: () => undefined,
      project: projectZ14,
      viewport: VIEW_SIZE,
      now: 0,
      ...sourceData,
    },
    pause,
  );
  while (!step.done) step = step.resume(pause);
  return step.result;
};

/** List text in draw order from the start of each fade. */
const visibleLabels = (result: PlacementResult) =>
  result.symbols
    .filter((labelSymbol) => labelSymbol.text?.fade.to === 1)
    .map((labelSymbol) => labelSymbol.key.split("|")[1]);

const quadsOf = (observed: PlacementResult, firstItem: number, total: number) =>
  Array.from({ length: total }, (_, itemIndex) => {
    const at = (firstItem + itemIndex) * QUAD_STRIDE;
    return Array.from(observed.quads.subarray(at, at + QUAD_STRIDE));
  });

describe("overlap rules", () => {
  it("prefers labels in higher layers", () => {
    const { layers } = compileStyleLayers(labelStyle([{}, {}]));
    const observed = placeLabel({
      layers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Lower", at: [4096, 4096] },
            { layer: 1, text: "Upper", at: [4100, 4100] },
            { layer: 0, text: "Apart", at: [4096, 6000] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Upper", "Apart"]);
  });

  it("allows collisions with text-allow-overlap", () => {
    const { layers: mapLayers } = compileStyleLayers(
      labelStyle([{ layout: { "text-allow-overlap": true } }, {}]),
    );
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Lower", at: [4096, 4096] },
            { layer: 1, text: "Upper", at: [4100, 4100] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Upper", "Lower"]);
  });

  it("skips blockers with text-ignore-placement", () => {
    const { layers: mapLayers } = compileStyleLayers(
      labelStyle([{}, { layout: { "text-ignore-placement": true } }]),
    );
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Lower", at: [4096, 4096] },
            { layer: 1, text: "Upper", at: [4100, 4100] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Upper", "Lower"]);
  });

  it("places low symbol-sort-key values first", () => {
    const { layers: mapLayers } = compileStyleLayers(
      labelStyle([{ layout: { "symbol-sort-key": ["get", "rank"] } }]),
    );
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Second", at: [4096, 4096], sortKey: 2 },
            { layer: 0, text: "First", at: [4100, 4100], sortKey: 1 },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["First"]);
  });

  it("expands collision boxes by text-padding", () => {
    // Scaling 32 units to 16 px per em leaves 8.7 px between labels.
    const captions = [
      { layer: 0, text: "AB", at: [4096, 4096] as const },
      { layer: 0, text: "CD", at: [4096 + 30 * 16, 4096] as const },
    ];
    const strings = (padding: number) =>
      visibleLabels(
        placeLabel({
          layers: compileStyleLayers(
            labelStyle([{ layout: { "text-padding": padding } }]),
          ).layers,
          tiles: [{ data: makeTile(DETAIL_TILE, captions) }],
        }),
      );
    expect(strings(4)).toEqual(["AB", "CD"]);
    expect(strings(5)).toEqual(["AB"]);
  });

  it("keeps the icon when optional text overlaps", () => {
    const iconImage = () => ({
      width: 8,
      height: 8,
      pixelRatio: 1,
      sdf: false,
    });
    const execute = (optional: boolean) => {
      const { layers: mapLayers } = compileStyleLayers(
        labelStyle([
          {
            layout: {
              "icon-image": "dot",
              "text-anchor": "top",
              "text-offset": [0, 3],
              "text-optional": optional,
            },
          },
          {},
        ]),
      );
      return placeLabel({
        layers: mapLayers,
        icon: iconImage,
        tiles: [
          {
            data: makeTile(DETAIL_TILE, [
              { layer: 0, text: "Below", at: [4096, 4096] },
              { layer: 1, text: "Blocker", at: [4096, 4096 + 60 * 16] },
            ]),
          },
        ],
      }).symbols.find((labelSymbol) => labelSymbol.layer === 0);
    };
    const withOptional = execute(true);
    expect(withOptional?.icon?.fade.to).toBe(1);
    expect(withOptional?.text).toBeUndefined();
    expect(execute(false)).toBeUndefined();
  });

  it("uses anchor zoom for visibility", () => {
    const captions = [{ layer: 0, text: "Town", at: [4096, 4096] as const }];
    const lookup = (minzoom: number, maxzoom: number) =>
      visibleLabels(
        placeLabel({
          layers: compileStyleLayers(labelStyle([{ minzoom, maxzoom }])).layers,
          tiles: [{ data: makeTile(DETAIL_TILE, captions) }],
        }),
      );
    expect(lookup(14, 15)).toEqual(["Town"]);
    expect(lookup(14.5, 24)).toEqual([]);
    expect(lookup(0, 14)).toEqual([]);
  });

  it("retries layout after glyph load", () => {
    const { layers } = compileStyleLayers(labelStyle([{}]));
    const tiles = [
      {
        data: makeTile(DETAIL_TILE, [
          { layer: 0, text: "Москва", at: [4096, 4096] },
        ]),
      },
    ];
    const layouts = createLayoutCache();
    const previous = placeLabel({ layers, tiles, layouts });
    expect(visibleLabels(previous)).toEqual([]);
    const loaded = placeLabel({
      layers,
      tiles,
      layouts,
      previous,
      glyph: () => fontGlyph(FONT_STACK, 65),
    });
    expect(visibleLabels(loaded)).toEqual(["Москва"]);
    expect(loaded.neededGlyphs).toEqual([]);
  });

  it("requests missing glyph ranges up front", () => {
    const { layers } = compileStyleLayers(labelStyle([{}]));
    const observed = placeLabel({
      layers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Москва", at: [4096, 4096] },
            { layer: 0, text: "Paris", at: [4096, 6000] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Paris"]);
    expect(observed.neededGlyphs).toEqual([
      { fontStack: FONT_STACK, ranges: [4] },
    ]);
  });
});

describe("labels shared by tiles", () => {
  it("shows a shared edge label once", () => {
    const { layers } = compileStyleLayers(labelStyle([{}]));
    const eastward: TileId = { z: 14, x: 101, y: 200 };
    const observed = placeLabel({
      layers,
      tiles: [
        {
          data: makeTile(eastward, [{ layer: 0, text: "Edge", at: [0, 4096] }]),
        },
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Edge", at: [8191, 4096] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Edge"]);
  });

  it("chooses the finer tile", () => {
    const { layers } = compileStyleLayers(labelStyle([{}]));
    const parentNode: TileId = { z: 13, x: 50, y: 100 };
    const childNode: TileId = { z: 14, x: 100, y: 200 };
    const observed = placeLabel({
      layers,
      tiles: [
        {
          data: makeTile(parentNode, [
            { layer: 0, text: "Town", at: [2048, 2048] },
          ]),
        },
        {
          data: makeTile(childNode, [
            { layer: 0, text: "Town", at: [4097, 4095] },
          ]),
        },
      ],
    });
    expect(observed.symbols.map(({ tile: mapTile }) => mapTile)).toEqual([
      childNode,
    ]);
  });

  it("retains local repeats and distinct labels", () => {
    const { layers: mapLayers } = compileStyleLayers(
      labelStyle([{ layout: { "text-allow-overlap": true } }]),
    );
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Same", at: [4096, 4096] },
            { layer: 0, text: "Same", at: [4097, 4096] },
            { layer: 0, text: "Other", at: [4096, 4096] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Same", "Same", "Other"]);
    expect(
      new Set(observed.symbols.map(({ key: keyName }) => keyName)).size,
    ).toBe(3);
  });
});

describe("labels along paths", () => {
  const pathLine = [
    [1000, 4096],
    [7000, 4096],
  ] as const;
  const strokeLayers = (keepUpright: boolean) =>
    compileStyleLayers(
      labelStyle([
        {
          layout: {
            "symbol-placement": "line-center",
            "text-keep-upright": keepUpright,
          },
        },
      ]),
    ).layers;

  it("gives each glyph a position and angle", () => {
    const observed = placeLabel({
      layers: strokeLayers(true),
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Main", line: pathLine },
          ]),
        },
      ],
    });
    const [symbol] = observed.symbols;
    expect(symbol?.text?.alignment).toBe("line");
    const quads = quadsOf(observed, symbol!.text!.firstQuad, 4);
    quads.forEach(([x, y, tx, ty], itemIndex) => {
      expect(x).toBeCloseTo(4000 + (itemIndex - 1.5) * 170.667, 1);
      expect(y).toBe(4096);
      expect(tx).toBeCloseTo(1, 10);
      expect(ty).toBeCloseTo(0, 10);
    });
  });

  it("turns text upright on a reversed line", () => {
    const backwards = [pathLine[1], pathLine[0]];
    const xCoordinates = (keepUpright: boolean) => {
      const observed = placeLabel({
        layers: strokeLayers(keepUpright),
        tiles: [
          {
            data: makeTile(DETAIL_TILE, [
              { layer: 0, text: "Main", line: backwards },
            ]),
          },
        ],
      });
      const content = observed.symbols[0]!.text!;
      return quadsOf(observed, content.firstQuad, content.quadCount).map(
        ([localX, , tx]) => [Math.round(localX!), Math.round(tx!)],
      );
    };
    const isUpright = xCoordinates(true);
    expect(isUpright.map(([, tx]) => tx)).toEqual([1, 1, 1, 1]);
    expect(isUpright.map(([localX]) => localX)).toEqual(
      isUpright.map(([localX]) => localX!).sort((first, b) => first - b),
    );
    const rawData = xCoordinates(false);
    expect(rawData.map(([, tx]) => tx)).toEqual([-1, -1, -1, -1]);
    expect(rawData.map(([x]) => x)).toEqual(
      rawData.map(([x]) => x!).sort((a, b) => b - a),
    );
  });

  it("offsets labels across the path with text-offset Y", () => {
    const placed = (cursor: number) => {
      const { layers: mapLayers } = compileStyleLayers(
        labelStyle([
          {},
          {
            layout: {
              "symbol-placement": "line-center",
              "text-offset": [0, cursor],
            },
          },
        ]),
      );
      return placeLabel({
        layers: mapLayers,
        tiles: [
          {
            data: makeTile(DETAIL_TILE, [
              { layer: 1, text: "Main", line: pathLine },
              { layer: 0, text: "X", at: [4000, 4096 + 32 * 16] },
            ]),
          },
        ],
      });
    };
    const on = placed(0);
    const below = placed(2);
    expect(visibleLabels(on)).toEqual(["Main", "X"]);
    expect(visibleLabels(below)).toEqual(["Main"]);
    const glyphTops = (observed: PlacementResult) => {
      const content = observed.symbols[0]!.text!;
      return quadsOf(observed, content.firstQuad, content.quadCount).map(
        (quad) => quad[5]!,
      );
    };
    const tops = glyphTops(on);
    glyphTops(below).forEach((top, itemIndex) =>
      expect(top).toBeCloseTo(tops[itemIndex]! + 32, 4),
    );
  });

  it("drops labels with an unprojectable glyph", () => {
    const { layers: mapLayers } = compileStyleLayers(
      labelStyle([
        {
          layout: {
            "symbol-placement": "line-center",
            "text-allow-overlap": true,
          },
        },
      ]),
    );
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Main", line: pathLine },
          ]),
        },
      ],
      project: (tile, x, y) => (x > 4100 ? undefined : projectZ14(tile, x, y)),
    });
    expect(observed.symbols.filter((symbol) => symbol.text)).toEqual([]);
  });

  it("aligns icons to the path, map or viewport", () => {
    const diagonalLength = [
      [1000, 1000],
      [7000, 7000],
    ] as const;
    const heading = (placement: string, alignment?: string) => {
      const { layers: mapLayers } = compileStyleLayers(
        labelStyle([
          {
            layout: {
              "symbol-placement": placement,
              "icon-image": "arrow",
              ...(alignment ? { "icon-rotation-alignment": alignment } : {}),
            },
          },
        ]),
      );
      const observed = placeLabel({
        layers: mapLayers,
        tiles: [
          {
            data: makeTile(DETAIL_TILE, [
              placement === "point"
                ? { layer: 0, at: [4000, 4000] }
                : { layer: 0, line: diagonalLength },
            ]),
          },
        ],
        icon: () => ({ width: 22, height: 14, pixelRatio: 1, sdf: false }),
      });
      const iconImage = observed.symbols[0]!.icon!;
      const [, , dx, dy] = quadsOf(observed, iconImage.firstQuad, 1)[0]!;
      return [dx, dy].map((sample) => Math.round(sample! * 1000) / 1000);
    };
    expect(heading("line-center")).toEqual([0.707, 0.707]);
    expect(heading("line-center", "map")).toEqual([0.707, 0.707]);
    expect(heading("line-center", "viewport")).toEqual([0, 0]);
    expect(heading("point")).toEqual([0, 0]);
    expect(heading("point", "map")).toEqual([1, 0]);
  });

  it("tests each glyph for overlap", () => {
    // The corners of the diagonal envelope stay unoccupied.
    const { layers: mapLayers } = compileStyleLayers(
      labelStyle([{}, { layout: { "symbol-placement": "line-center" } }]),
    );
    const diagonalLength = [
      [1000, 1000],
      [7000, 7000],
    ] as const;
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 1, text: "Main", line: diagonalLength },
            { layer: 0, text: "X", at: [4000 + 22 * 16, 4000 - 22 * 16] },
            { layer: 0, text: "Y", at: [4000 + 12 * 16, 4000 + 12 * 16] },
          ]),
        },
      ],
    });
    expect(visibleLabels(observed)).toEqual(["Main", "X"]);
  });
});

describe("split streets", () => {
  it("fits street names to joined segments", () => {
    // Fitting 272 px requires joining all four 75 px fragments.
    const mapStyle = {
      version: 8,
      sources: {
        s: { type: "vector", tiles: ["https://example.invalid/{z}/{x}/{y}"] },
      },
      layers: [
        {
          id: "streets",
          type: "symbol",
          source: "s",
          "source-layer": "transportation_name",
          layout: {
            "symbol-placement": "line",
            "text-field": ["get", "name"],
            "text-font": [FONT_STACK],
          },
        },
      ],
    } as StyleSpecification;
    const { layers: mapLayers } = compileStyleLayers(mapStyle);
    const testData = buildVectorTileData(
      new Uint8Array(
        readFileSync(resolve("test/fixtures/vector/split-lines.mvt")),
      ),
      {
        layers: mapLayers,
        source: "s",
        sourceZoom: { minzoom: 0, maxzoom: 14 },
        tile: DETAIL_TILE,
      },
    );
    expect(
      visibleLabels(
        placeLabel({ layers: mapLayers, tiles: [{ data: testData }] }),
      ),
    ).toEqual(["Long Canal Street"]);
  });
});

describe("incremental placement and fades", () => {
  const crowdedTiles = (): readonly LabelTile[] => {
    const captions = (mapLayer: number, cursor: number): TextLabel[] =>
      Array.from({ length: 60 }, (_, itemIndex) => ({
        layer: mapLayer,
        text: "Label " + itemIndex,
        at: [
          ((itemIndex * 977 + cursor) % 7800) + 100,
          ((itemIndex * 613 + cursor * 3) % 7800) + 100,
        ] as const,
      }));
    return [
      { data: makeTile(DETAIL_TILE, [...captions(0, 0), ...captions(1, 300)]) },
      {
        data: makeTile({ z: 14, x: 101, y: 200 }, [
          ...captions(0, 50),
          ...captions(1, 500),
        ]),
      },
    ];
  };
  const mapLayers = compileStyleLayers(labelStyle([{}, {}])).layers;

  it("produces identical labels after pauses", () => {
    const whole = placeLabel({ layers: mapLayers, tiles: crowdedTiles() });
    let invocations = 0;
    const everyThird = placeLabel(
      { layers: mapLayers, tiles: crowdedTiles() },
      () => ++invocations % 3 === 0,
    );
    const always = placeLabel(
      { layers: mapLayers, tiles: crowdedTiles() },
      () => true,
    );
    expect(visibleLabels(whole).length).toBeGreaterThan(10);
    expect(visibleLabels(whole).length).toBeLessThan(240);
    expect(everyThird).toEqual(whole);
    expect(always).toEqual(whole);
  });

  it("yields a continuation on pause", () => {
    const step = placeSymbols(
      {
        layers: mapLayers,
        tiles: crowdedTiles(),
        glyph: fontGlyph,
        icon: () => undefined,
        project: projectZ14,
        viewport: VIEW_SIZE,
        now: 0,
      },
      () => true,
    );
    expect(step.done).toBe(false);
  });

  it("keeps keys and fade progress across a short pan", () => {
    const firstItem = placeLabel({
      layers: mapLayers,
      tiles: crowdedTiles(),
      now: 1000,
    });
    const moved = placeLabel({
      layers: mapLayers,
      tiles: crowdedTiles(),
      previous: firstItem,
      now: 1100,
      project: viewCamera(14, ...worldPosition(4096 + 3 * 16, 4096 - 2 * 16)),
    });
    const byPosition = (result: PlacementResult) =>
      new Map(
        result.symbols.map((labelSymbol) => [
          [
            labelSymbol.layer,
            labelSymbol.tile.x,
            labelSymbol.x,
            labelSymbol.y,
          ].join(),
          labelSymbol,
        ]),
      );
    const initial = byPosition(firstItem);
    const updated = byPosition(moved);
    expect(updated.size).toBeGreaterThanOrEqual(initial.size);
    expect(updated.size).toBeLessThan(initial.size + 5);
    // Symbols entering the padded area skip the initial fade.
    const fadingIn = firstItem.symbols.filter(
      ({ text: content }) => content?.fade.from === 0,
    );
    expect(fadingIn.length).toBeGreaterThan(firstItem.symbols.length / 2);
    for (const symbol of firstItem.symbols)
      expect(symbol.text?.fade).toMatchObject({ to: 1, start: 1000 });
    for (const [place, symbol] of initial) {
      const nextValue = updated.get(place)!;
      expect(nextValue.key).toBe(symbol.key);
      expect(nextValue.text?.fade.from).toBeCloseTo(
        opacityAt(symbol.text!.fade, 1100, 300),
        10,
      );
      expect(nextValue.text?.fade.to).toBe(1);
    }
  });

  it("delays fades until the first draw", () => {
    const tile = (labels: readonly TextLabel[]) => [
      { data: makeTile(DETAIL_TILE, labels) },
    ];
    const retained = { layer: 0, text: "Kept", at: [4096, 4096] } as const;
    const firstItem = commitPlacement(
      placeLabel({ layers: mapLayers, tiles: tile([retained]), now: 0 }),
      undefined,
      0,
    );
    const nextValue = commitPlacement(
      placeLabel({
        layers: mapLayers,
        tiles: tile([retained, { layer: 0, text: "New", at: [4096, 6000] }]),
        previous: firstItem,
        now: 1000,
      }),
      firstItem,
      1200,
    );
    expect(nextValue.time).toBe(1200);
    const fades = (observed: PlacementResult) =>
      Object.fromEntries(
        observed.symbols.map((symbol) => [
          symbol.key.split("|")[1],
          symbol.text?.fade,
        ]),
      );
    expect(fades(nextValue)).toEqual({
      Kept: { from: 1, to: 1, start: 1200 },
      New: { from: 0, to: 1, start: 1200 },
    });
    const gone = commitPlacement(
      placeLabel({
        layers: mapLayers,
        tiles: [],
        previous: nextValue,
        now: 1300,
      }),
      nextValue,
      1350,
    );
    expect(fades(gone)).toEqual({
      Kept: { from: 1, to: 0, start: 1350 },
      New: { from: 0.5, to: 0, start: 1350 },
    });
  });

  it("keeps parent keys on child tiles", () => {
    const parentNode: TileId = { z: 13, x: 50, y: 100 };
    const fromParent = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(parentNode, [
            { layer: 0, text: "Town", at: [2048, 2048] },
          ]),
        },
      ],
      now: 0,
    });
    const fromChild = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Town", at: [4097, 4095] },
          ]),
        },
      ],
      previous: fromParent,
      now: 1000,
    });
    expect(fromChild.symbols.map(({ key: keyName }) => keyName)).toEqual(
      fromParent.symbols.map(({ key: keyName }) => keyName),
    );
    expect(fromChild.symbols[0]?.text?.fade).toEqual({
      from: 1,
      to: 1,
      start: 1000,
    });
  });

  it("keeps removed tiles visible through fade-out", () => {
    const shownBefore = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "Gone", at: [4096, 4096] },
          ]),
        },
      ],
      now: 0,
    });
    const updated = placeLabel({
      layers: mapLayers,
      tiles: [],
      previous: shownBefore,
      now: 1000,
    });
    const [symbol] = updated.symbols;
    expect(symbol?.key).toBe(shownBefore.symbols[0]?.key);
    expect(symbol?.text?.fade).toEqual({ from: 1, to: 0, start: 1000 });
    expect(quadsOf(updated, symbol!.text!.firstQuad, 4)).toEqual(
      quadsOf(shownBefore, shownBefore.symbols[0]!.text!.firstQuad, 4),
    );
    const later = placeLabel({
      layers: mapLayers,
      tiles: [],
      previous: updated,
      now: 1400,
    });
    expect(later.symbols).toEqual([]);
  });

  it("aligns point text to the viewport", () => {
    const observed = placeLabel({
      layers: mapLayers,
      tiles: [
        {
          data: makeTile(DETAIL_TILE, [
            { layer: 0, text: "AB", at: [4096, 4096] },
          ]),
        },
      ],
    });
    const content = observed.symbols[0]!.text!;
    expect(content).toMatchObject({
      alignment: "viewport",
      size: 16,
      quadCount: 2,
    });
    const scaleFactor = 16 / 24;
    expect(quadsOf(observed, content.firstQuad, 2)).toEqual(
      [
        [
          4096,
          4096,
          0,
          0,
          (-16 + 1 - 3) * scaleFactor,
          (-17 + 7 - 3) * scaleFactor,
          20 * scaleFactor,
          23 * scaleFactor,
          65,
        ],
        [
          4096,
          4096,
          0,
          0,
          (0 + 1 - 3) * scaleFactor,
          (-17 + 7 - 3) * scaleFactor,
          20 * scaleFactor,
          23 * scaleFactor,
          66,
        ],
      ].map((quad) => quad.map((sample) => Math.fround(sample))),
    );
  });
});

describe("placement culling and reuse", () => {
  const labelGrid = (): readonly LabelTile[] => [
    {
      data: makeTile(
        DETAIL_TILE,
        Array.from({ length: 32 * 32 }, (_, itemIndex) => ({
          layer: 0,
          text: "L" + itemIndex,
          at: [
            128 + (itemIndex % 32) * 256,
            128 + Math.floor(itemIndex / 32) * 256,
          ],
        })),
      ),
    },
  ];
  const layers = compileStyleLayers(labelStyle([{}])).layers;
  const [middleX, middleY] = worldPosition(4096, 4096);
  const projectZ19 = viewCamera(19, middleX * 32, middleY * 32);

  it("skips distant labels", () => {
    let projectedPoints = 0;
    const locate: PlacementInput["project"] = (mapTile, tileX, tileY) => {
      projectedPoints++;
      return projectZ19(mapTile, tileX, tileY);
    };
    const locateArea: PlacementInput["locateArea"] = (
      mapTile,
      x1,
      y1,
      x2,
      y2,
    ) => [
      locate(mapTile, x1, y1),
      locate(mapTile, x2, y1),
      locate(mapTile, x1, y2),
      locate(mapTile, x2, y2),
    ];
    const project: PlacementInput["project"] = (mapTile, tileX, tileY) => {
      const position = locate(mapTile, tileX, tileY)!;
      return position.x < -100 ||
        position.x > VIEW_SIZE.width + 100 ||
        position.y < -100 ||
        position.y > VIEW_SIZE.height + 100
        ? undefined
        : position;
    };
    const result = placeLabel({
      layers,
      tiles: labelGrid(),
      project,
      locateArea,
    });
    // Both axes of the 400 by 300 view include 3968 and 4224.
    expect(visibleLabels(result).sort()).toEqual(
      ["L495", "L496", "L527", "L528"].sort(),
    );
    expect(projectedPoints).toBeLessThan(350);
  });

  it("shares cell projections across layers", () => {
    const layers = compileStyleLayers(labelStyle([{}, {}])).layers;
    const data = makeTile(DETAIL_TILE, [
      { layer: 0, text: "West", at: [4200, 4200] },
      { layer: 1, text: "East", at: [5060, 5060] },
    ]);
    let bounds = 0;
    const result = placeLabel({
      layers,
      tiles: [{ data }],
      locateArea(tile, x1, y1, x2, y2) {
        bounds++;
        return [projectZ14(tile, x1, y1), projectZ14(tile, x2, y2)];
      },
    });
    expect(visibleLabels(result).sort()).toEqual(["East", "West"]);
    expect(bounds).toBe(1);
  });

  it("ignores layers outside visible zooms", () => {
    let projectedPoints = 0;
    const project: PlacementInput["project"] = (mapTile, tileX, tileY) => {
      projectedPoints++;
      return projectZ19(mapTile, tileX, tileY);
    };
    const below = compileStyleLayers(labelStyle([{ minzoom: 20 }])).layers;
    const result = placeLabel({ layers: below, tiles: labelGrid(), project });
    expect(visibleLabels(result)).toEqual([]);
    expect(projectedPoints).toBe(256);
  });

  it("caches layouts across placements", () => {
    let queries = 0;
    const countGlyphLookup = (fontStack: string, codePoint: number) => {
      queries++;
      return fontGlyph(fontStack, codePoint);
    };
    const labelLayouts = createLayoutCache();
    const tiles = labelGrid();
    const firstItem = placeLabel({
      layers,
      tiles,
      glyph: countGlyphLookup,
      layouts: labelLayouts,
    });
    const initialQueries = queries;
    const second = placeLabel({
      layers,
      tiles,
      glyph: countGlyphLookup,
      layouts: labelLayouts,
      previous: firstItem,
    });
    expect(initialQueries).toBeGreaterThan(0);
    expect(queries).toBe(initialQueries);
    expect(second.symbols.map((labelSymbol) => labelSymbol.key)).toEqual(
      firstItem.symbols.map((symbol) => symbol.key),
    );
    expect(second.quads).toEqual(firstItem.quads);
  });
});

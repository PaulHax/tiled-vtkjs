import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { GLYPH_BORDER, parseGlyphPbf, type GlyphMetrics } from "./glyphPbf";
import {
  ONE_EM,
  allowsLetterSpacing,
  shapeIcon,
  shapeText,
  type ShapeTextOptions,
  type Shaping,
  type SymbolAnchor,
  type TextJustify,
} from "./shaping";

const fontFamily = "Synthetic Sans Regular";
// Uneven widths reveal spacing mistakes across scripts.
const fontGlyphs = new Map<number, GlyphMetrics>();
for (const [firstItem, last] of [
  [33, 126],
  [1024, 1279],
])
  for (let identifier = firstItem!; identifier <= last!; identifier++) {
    const advance = 8 + (identifier % 7);
    fontGlyphs.set(identifier, {
      width: advance - 2,
      height: 17,
      left: 1,
      top: -7,
      advance,
    });
  }
fontGlyphs.set(32, { width: 0, height: 0, left: 0, top: -26, advance: 6 });
const sampleGlyphs = new Map<number, GlyphMetrics>();
for (const interval of ["0-255.pbf", "1024-1279.pbf"])
  for (const fontGlyph of parseGlyphPbf(
    readFileSync(
      resolve(
        import.meta.dirname,
        "../../../test/fixtures/vector/glyphs",
        fontFamily,
        interval,
      ),
    ),
  ))
    sampleGlyphs.set(fontGlyph.id, fontGlyph.metrics);
const lookup = (charCode: number) => fontGlyphs.get(charCode);

const MAPLIBRE_ROOT = "../../../node_modules/maplibre-gl/src/";
const { shapeText: mapLibreShapeText, shapeIcon: mapLibreShapeIcon } =
  (await import(/* @vite-ignore */ MAPLIBRE_ROOT + "symbol/shaping.ts")) as {
    shapeText: (...params: unknown[]) => ReferenceShaping | false;
    shapeIcon: (...params: unknown[]) => Record<string, number>;
  };

type ReferenceShaping = {
  positionedLines: {
    positionedGlyphs: { glyph: number; x: number; y: number }[];
  }[];
  top: number;
  bottom: number;
  left: number;
  right: number;
};

const glyphMap = (glyphs: ReadonlyMap<number, GlyphMetrics>) => ({
  [fontFamily]: {
    default: Object.fromEntries(
      [...glyphs].map(([identifier, measurements]) => [
        String.fromCodePoint(identifier),
        {
          id: identifier,
          bitmap: {
            width: measurements.width + 2 * GLYPH_BORDER,
            height: measurements.height + 2 * GLYPH_BORDER,
          },
          metrics: measurements,
        },
      ]),
    ),
  },
});
const positions = (glyphs: ReadonlyMap<number, GlyphMetrics>) => ({
  [fontFamily]: {
    default: Object.fromEntries(
      [...glyphs].map(([identifier, measurements]) => [
        String.fromCodePoint(identifier),
        {
          rect: {
            x: 0,
            y: 0,
            w: measurements.width + 2 * GLYPH_BORDER + 2,
            h: measurements.height + 2 * GLYPH_BORDER + 2,
          },
          metrics: measurements,
        },
      ]),
    ),
  },
});

const referenceImpl = (
  content: string,
  config: ShapeTextOptions,
  font: ReadonlyMap<number, GlyphMetrics> = fontGlyphs,
) => {
  const shapedText = mapLibreShapeText(
    {
      sections: [
        {
          text: content,
          image: null,
          scale: null,
          fontStack: null,
          verticalAlign: null,
        },
      ],
    },
    glyphMap(font),
    positions(font),
    {},
    fontFamily,
    config.maxWidth,
    config.lineHeight,
    config.anchor,
    config.justify,
    config.spacing,
    config.offset,
    1,
    false,
    16,
    16,
  );
  return shapedText
    ? {
        lines: shapedText.positionedLines.map((pathLine) =>
          pathLine.positionedGlyphs.map(({ glyph: fontGlyph, x, y }) => [
            fontGlyph,
            x,
            y,
          ]),
        ),
        box: [
          shapedText.top,
          shapedText.bottom,
          shapedText.left,
          shapedText.right,
        ],
      }
    : undefined;
};

const actual = (shapedText: Shaping | undefined) =>
  shapedText
    ? {
        lines: shapedText.lines.map((pathLine) =>
          pathLine.glyphs.map(({ codePoint: charCode, x, y }) => [
            charCode,
            x,
            y,
          ]),
        ),
        box: [
          shapedText.top,
          shapedText.bottom,
          shapedText.left,
          shapedText.right,
        ],
      }
    : undefined;

const baseValue: ShapeTextOptions = {
  maxWidth: 10 * ONE_EM,
  lineHeight: 1.2 * ONE_EM,
  anchor: "center",
  justify: "center",
  spacing: 0,
  offset: [0, 0],
};

const examples: [string, string, Partial<ShapeTextOptions>][] = [
  ["single line", "Springfield", {}],
  ["two lines at a newline", "Springfield\nСпрингфилд", {}],
  [
    "lines broken at the maximum width",
    "Springfield Airfield Airport Terminal",
    { maxWidth: 5 * ONE_EM },
  ],
  ["letter spacing", "Synthetic Sea", { spacing: 0.2 * ONE_EM }],
  [
    "letter spacing over two lines",
    "Synthetic River Синтетическая река",
    { spacing: 0.1 * ONE_EM, maxWidth: 5 * ONE_EM },
  ],
  ["uppercase", "SPRINGFIELD\nСПРИНГФИЛД", { spacing: 0.1 * ONE_EM }],
  ["left justified", "Springfield\nRegional", { justify: "left" }],
  ["right justified", "Springfield\nRegional", { justify: "right" }],
  [
    "an offset and a line height",
    "Springfield Airfield",
    { offset: [0, 0.6 * ONE_EM], lineHeight: 1.5 * ONE_EM, maxWidth: 9 * 24 },
  ],
  [
    "no breaks for line placement",
    "Coastal Highway Main Street",
    {
      maxWidth: Infinity,
    },
  ],
  ["an empty line between lines", "Main\n\nStreet", {}],
  ["spaces trimmed at the ends of lines", "  Elm  Street  \n  X ", {}],
  [
    "a break before an opening parenthesis",
    "Springfield (Regional)",
    {
      maxWidth: 4 * ONE_EM,
    },
  ],
  ["glyphs missing from the ranges", "Spring一field\u{1f600}", {}],
];

const labelAnchors: SymbolAnchor[] = [
  "center",
  "left",
  "right",
  "top",
  "bottom",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
];

describe("shapeText", () => {
  it.each(examples)(
    "positions glyphs in %s like MapLibre",
    (_name, content, overrides) => {
      const config = { ...baseValue, ...overrides };
      const expectedValue = referenceImpl(content, config);
      expect(expectedValue?.lines.flat().length).toBeGreaterThan(0);
      expect(actual(shapeText(content, lookup, config))).toEqual(expectedValue);
    },
  );

  it("balances line widths after wrapping", () => {
    const shapedText = shapeText(
      "Springfield Airfield Airport Terminal",
      lookup,
      {
        ...baseValue,
        maxWidth: 5 * ONE_EM,
      },
    )!;
    expect(
      shapedText.lines.map((pathLine) =>
        String.fromCodePoint(
          ...pathLine.glyphs.map(({ codePoint: charCode }) => charCode),
        ),
      ),
    ).toEqual(["Springfield", "Airfield", "Airport", "Terminal"]);
  });

  it.each(labelAnchors)("aligns wrapped text at %s like MapLibre", (anchor) => {
    for (const justify of ["left", "center", "right"] as TextJustify[]) {
      const options = {
        ...baseValue,
        anchor,
        justify,
        offset: [3, -5] as const,
      };
      const text = "Springfield\nRegional";
      expect(actual(shapeText(text, lookup, options))).toEqual(
        referenceImpl(text, options),
      );
    }
  });

  it("lays out fixture glyphs like MapLibre", () => {
    const content = "ABBA OA\nБЖ";
    const fontGlyph = (charCode: number) => sampleGlyphs.get(charCode);
    const config = { ...baseValue, spacing: 0.1 * ONE_EM };
    const expectedValue = referenceImpl(content, config, sampleGlyphs);
    expect(expectedValue?.lines.length).toBe(2);
    expect(actual(shapeText(content, fontGlyph, config))).toEqual(
      expectedValue,
    );
  });

  it("spaces one line by glyph advance", () => {
    const shapedText = shapeText("AB", lookup, baseValue)!;
    const a = fontGlyphs.get(0x41)!.advance;
    const b = fontGlyphs.get(0x42)!.advance;
    const boxWidth = a + b;
    expect(shapedText.left).toBe(-boxWidth / 2);
    expect(shapedText.right).toBe(boxWidth / 2);
    expect(shapedText.top).toBe(-0.6 * ONE_EM);
    expect(shapedText.bottom).toBeCloseTo(0.6 * ONE_EM, 12);
    const [firstItem, nextValue] = shapedText.lines[0]!.glyphs;
    expect(firstItem!.x).toBe(-boxWidth / 2);
    expect(nextValue!.x).toBe(-boxWidth / 2 + a);
    expect(firstItem!.y).toBe(-17);
  });

  it("omits runs without visible glyphs", () => {
    expect(shapeText("一二", lookup, baseValue)).toBeUndefined();
    expect(shapeText("", lookup, baseValue)).toBeUndefined();
  });

  it("disables letter spacing only for cursive scripts", () => {
    expect(allowsLetterSpacing("Springfield Спрингфилд")).toBe(true);
    expect(allowsLetterSpacing("القاهرة")).toBe(false);
  });
});

describe("shapeIcon", () => {
  it.each(labelAnchors)("anchors icons at %s like MapLibre", (anchor) => {
    const expected = mapLibreShapeIcon(
      { displaySize: [17, 9] },
      [2, -3],
      anchor,
    );
    expect(shapeIcon(17, 9, [2, -3], anchor)).toEqual({
      top: expected.top,
      bottom: expected.bottom,
      left: expected.left,
      right: expected.right,
    });
  });

  it("centers icons by default", () => {
    expect(shapeIcon(20, 10, [0, 0], "center")).toEqual({
      top: -5,
      bottom: 5,
      left: -10,
      right: 10,
    });
  });
});

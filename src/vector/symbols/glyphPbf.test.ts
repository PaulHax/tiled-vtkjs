import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  GLYPH_BORDER,
  GlyphFormatError,
  glyphRange,
  glyphRangeName,
  parseGlyphPbf,
} from "./glyphPbf";

const fontGlyphs = resolve(
  import.meta.dirname,
  "../../../test/fixtures/vector/glyphs/Synthetic Sans Regular",
);
const readFixture = (name: string) =>
  new Uint8Array(readFileSync(resolve(fontGlyphs, name)));

type ReferenceGlyph = {
  id: number;
  bitmap: { width: number; height: number; data: Uint8Array };
  metrics: Record<string, number>;
};

const referenceParser = async () => {
  const rootNode = dirname(
    createRequire(import.meta.url).resolve("maplibre-gl/package.json"),
  );
  const loadedModule = (await import(
    /* @vite-ignore */ resolve(rootNode, "src/style/parse_glyph_pbf.ts")
  )) as { parseGlyphPbf: (testData: Uint8Array) => ReferenceGlyph[] };
  return loadedModule.parseGlyphPbf;
};

const parseReference = await referenceParser();

describe("parseGlyphPbf", () => {
  it.each(["0-255.pbf", "1024-1279.pbf"])(
    "decodes %s like MapLibre",
    (fieldName) => {
      const bytes = readFixture(fieldName);
      const expectedValue = parseReference(bytes);
      const parsedData = parseGlyphPbf(bytes);
      expect(parsedData.length).toBe(expectedValue.length);
      parsedData.forEach((fontGlyph, itemIndex) => {
        const baseline = expectedValue[itemIndex]!;
        expect(fontGlyph.id).toBe(baseline.id);
        expect(fontGlyph.metrics).toEqual(baseline.metrics);
        expect(baseline.bitmap.width).toBe(
          fontGlyph.metrics.width + 2 * GLYPH_BORDER,
        );
        expect(baseline.bitmap.height).toBe(
          fontGlyph.metrics.height + 2 * GLYPH_BORDER,
        );
        expect(fontGlyph.bitmap).toEqual(new Uint8Array(baseline.bitmap.data));
      });
    },
  );

  it("retains the recorded glyph metrics", () => {
    const table = parseGlyphPbf(readFixture("0-255.pbf")).map(
      ({ id, metrics }) => [
        id,
        metrics.width,
        metrics.height,
        metrics.left,
        metrics.top,
        metrics.advance,
      ],
    );
    expect(table).toEqual([
      [32, 0, 0, 0, -26, 6],
      [46, 3, 3, 1, -23, 5],
      [65, 14, 17, 0, -7, 14],
      [66, 11, 17, 2, -7, 13],
      [79, 15, 17, 1, -7, 17],
      [97, 10, 12, 1, -12, 12],
      [106, 6, 21, -2, -9, 5],
    ]);
    expect(
      parseGlyphPbf(readFixture("1024-1279.pbf")).map(({ id }) => id),
    ).toEqual([1041, 1046, 1054]);
  });

  it("pads absent bitmaps and borders with zeros", () => {
    const space = parseGlyphPbf(readFixture("0-255.pbf"))[0]!;
    expect(space.bitmap).toEqual(new Uint8Array(36));
  });

  it("places the SDF boundary at 192", () => {
    const fontGlyph = parseGlyphPbf(readFixture("0-255.pbf")).find(
      ({ id }) => id === 65,
    )!;
    const stride = fontGlyph.metrics.width + 2 * GLYPH_BORDER;
    const centerPixel =
      fontGlyph.bitmap[(GLYPH_BORDER + 8) * stride + GLYPH_BORDER + 7]!;
    expect(centerPixel).toBeGreaterThan(192);
    expect(fontGlyph.bitmap[0]).toBeLessThan(192);
  });

  it("diagnoses malformed glyph records", () => {
    const byteView = readFixture("0-255.pbf");
    for (let length = 1; length < byteView.length; length += 7) {
      try {
        parseGlyphPbf(byteView.subarray(0, length));
      } catch (cause) {
        expect(cause).toBeInstanceOf(GlyphFormatError);
      }
    }
    expect(() =>
      parseGlyphPbf(byteView.subarray(0, byteView.length - 3)),
    ).toThrow(GlyphFormatError);
    const invalidSize = new Uint8Array([
      0x0a, 0x0c, 0x1a, 0x0a, 0x08, 0x41, 0x12, 0x02, 0, 0, 0x18, 1, 0x20, 1,
    ]);
    expect(() => parseGlyphPbf(invalidSize)).toThrow(
      "bitmap needs 49 bytes but received 2",
    );
    const absentId = new Uint8Array([0x0a, 0x04, 0x1a, 0x02, 0x18, 0x01]);
    expect(() => parseGlyphPbf(absentId)).toThrow("Glyph requires an id");
  });
});

describe("font range URLs", () => {
  it("names ranges by code point", () => {
    expect(glyphRange(65)).toBe(0);
    expect(glyphRangeName(glyphRange(1046))).toBe("1024-1279");
    expect(glyphRangeName(glyphRange(0x1f600))).toBe("128512-128767");
  });
});

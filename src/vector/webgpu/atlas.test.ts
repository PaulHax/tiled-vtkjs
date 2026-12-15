import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { GLYPH_BORDER, parseGlyphPbf, type Glyph } from "../symbols/glyphPbf";
import { createShelfPacker } from "../symbols/shelfPacker";
import { parseSpriteIndex, type Sprite } from "../symbols/sprite";
import { createGlyphAtlas, type GlyphAtlas } from "./glyphAtlas";
import { createSpriteAtlas } from "./spriteAtlas";

const samples = resolve(import.meta.dirname, "../../../test/fixtures/vector");
const FONT_STACK = "Synthetic Sans Regular";
const fontGlyphs = [
  ...parseGlyphPbf(
    readFileSync(resolve(samples, "glyphs", FONT_STACK, "0-255.pbf")),
  ),
  ...parseGlyphPbf(
    readFileSync(resolve(samples, "glyphs", FONT_STACK, "1024-1279.pbf")),
  ),
];

const glyphPixels = (
  atlas: GlyphAtlas,
  codePoint: number,
  font = FONT_STACK,
) => {
  const sample = atlas.get(font, codePoint)!;
  const { size: dimension, data: testData } = atlas.image();
  const out = new Uint8Array(sample.width * sample.height);
  for (let row = 0; row < sample.height; row++)
    out.set(
      testData.subarray(
        (sample.y + row) * dimension + sample.x,
        (sample.y + row) * dimension + sample.x + sample.width,
      ),
      row * sample.width,
    );
  return out;
};

const positions = (
  atlas: GlyphAtlas,
  list: readonly Glyph[],
  font = FONT_STACK,
) =>
  list.map(({ id: identifier }) => {
    const { x, y, width, height } = atlas.get(font, identifier)!;
    return [identifier, x, y, width, height];
  });

describe("createShelfPacker", () => {
  it("packs consistently with a one-texel gap", () => {
    const dimensions = [
      [10, 12],
      [5, 5],
      [10, 12],
      [30, 4],
      [8, 11],
      [40, 20],
    ] as const;
    const execute = () => {
      const atlasPacker = createShelfPacker(64, 64);
      return dimensions.map(([w, h]) => atlasPacker.pack(w, h));
    };
    const placed = execute();
    expect(execute()).toEqual(placed);
    const rects = placed.map((location, itemIndex) => ({
      ...location!,
      w: dimensions[itemIndex]![0] + 1,
      h: dimensions[itemIndex]![1] + 1,
    }));
    for (const rectangle of rects) {
      expect(rectangle.x).toBeGreaterThanOrEqual(0);
      expect(rectangle.y).toBeGreaterThanOrEqual(0);
      expect(rectangle.x + rectangle.w - 1).toBeLessThanOrEqual(64);
      expect(rectangle.y + rectangle.h - 1).toBeLessThanOrEqual(64);
    }
    for (const first of rects)
      for (const second of rects)
        if (first !== second)
          expect(
            first.x + first.w <= second.x ||
              second.x + second.w <= first.x ||
              first.y + first.h <= second.y ||
              second.y + second.h <= first.y,
          ).toBe(true);
  });

  it("keeps coordinates after growth and refuses overflow", () => {
    const atlasPacker = createShelfPacker(16, 16);
    const firstItem = atlasPacker.pack(15, 15)!;
    expect(firstItem).toBeDefined();
    expect(atlasPacker.pack(4, 4)).toBeUndefined();
    atlasPacker.resize(32, 32);
    const added = [atlasPacker.pack(4, 4)!, atlasPacker.pack(20, 4)!];
    for (const [rectangle, w, h] of [
      [added[0]!, 4, 4],
      [added[1]!, 20, 4],
    ] as const) {
      expect(rectangle.x + w).toBeLessThanOrEqual(32);
      expect(rectangle.y + h).toBeLessThanOrEqual(32);
      expect(
        rectangle.x >= firstItem.x + 16 || rectangle.y >= firstItem.y + 16,
      ).toBe(true);
    }
  });
});

describe("createGlyphAtlas", () => {
  it("writes each bitmap into its rectangle", () => {
    const textureAtlas = createGlyphAtlas({ initialSize: 64 });
    expect(textureAtlas.add(FONT_STACK, fontGlyphs)).toEqual([]);
    for (const fontGlyph of fontGlyphs) {
      const sample = textureAtlas.get(FONT_STACK, fontGlyph.id)!;
      expect(sample.metrics).toEqual(fontGlyph.metrics);
      if (!fontGlyph.metrics.width) {
        expect([sample.width, sample.height]).toEqual([0, 0]);
        continue;
      }
      expect(sample.width).toBe(fontGlyph.metrics.width + 2 * GLYPH_BORDER);
      expect(glyphPixels(textureAtlas, fontGlyph.id)).toEqual(fontGlyph.bitmap);
    }
  });

  it("keeps repeated glyphs in place", () => {
    const encode = () => {
      const textureAtlas = createGlyphAtlas({ initialSize: 64 });
      textureAtlas.add(FONT_STACK, fontGlyphs);
      textureAtlas.add("Other Font", fontGlyphs.slice(2, 5));
      return textureAtlas;
    };
    const firstItem = encode();
    const nextValue = encode();
    expect(positions(nextValue, fontGlyphs)).toEqual(
      positions(firstItem, fontGlyphs),
    );
    expect(nextValue.image().data).toEqual(firstItem.image().data);
    expect(positions(firstItem, fontGlyphs.slice(2, 5), "Other Font")).toEqual(
      positions(nextValue, fontGlyphs.slice(2, 5), "Other Font"),
    );
  });

  it("doubles side length without relocating glyphs", () => {
    const textureAtlas = createGlyphAtlas({ initialSize: 32, maxSize: 128 });
    textureAtlas.add(FONT_STACK, fontGlyphs.slice(0, 2));
    const before = positions(textureAtlas, fontGlyphs.slice(0, 2));
    const sizeBefore = textureAtlas.image().size;
    expect(textureAtlas.add(FONT_STACK, fontGlyphs.slice(2))).toEqual([]);
    const sizeAfter = textureAtlas.image().size;
    expect(sizeAfter).toBeGreaterThan(sizeBefore);
    expect(sizeAfter).toBeLessThanOrEqual(128);
    expect(Math.log2(sizeAfter / sizeBefore) % 1).toBe(0);
    expect(positions(textureAtlas, fontGlyphs.slice(0, 2))).toEqual(before);
    for (const fontGlyph of fontGlyphs.filter(
      ({ metrics: measurements }) => measurements.width,
    ))
      expect(glyphPixels(textureAtlas, fontGlyph.id)).toEqual(fontGlyph.bitmap);
  });

  it("caps growth between powers of two", () => {
    const atlas = createGlyphAtlas({ initialSize: 32, maxSize: 48 });
    expect(atlas.add(FONT_STACK, fontGlyphs).length).toBeGreaterThan(0);
    expect(atlas.image().size).toBe(48);
  });
  it("returns glyphs that exceed the size limit", () => {
    const textureAtlas = createGlyphAtlas({ initialSize: 32, maxSize: 32 });
    const rejected = textureAtlas.add(FONT_STACK, fontGlyphs);
    expect(rejected.length).toBeGreaterThan(0);
    for (const fontGlyph of rejected)
      expect(textureAtlas.get(FONT_STACK, fontGlyph.id)).toBeUndefined();
    expect(textureAtlas.residentBytes()).toBe(0);
  });
});

describe("createSpriteAtlas", () => {
  it("reserves space between packed icons", () => {
    const itemIndex = parseSpriteIndex(
      JSON.parse(readFileSync(resolve(samples, "sprite/sprite.json"), "utf8")),
    );
    const pixelWidth = 24;
    const pixelHeight = 26;
    // Each pixel identifies its source position.
    const pixelData = new Uint8Array(pixelWidth * pixelHeight * 4);
    for (let texelY = 0; texelY < pixelHeight; texelY++)
      for (let texelX = 0; texelX < pixelWidth; texelX++)
        pixelData.set(
          [texelX, texelY, 7, 255],
          (texelY * pixelWidth + texelX) * 4,
        );
    const spriteImage: Sprite = {
      index: itemIndex,
      sheet: { width: pixelWidth, height: pixelHeight, pixels: pixelData },
      pixelRatio: 1,
    };
    const textureAtlas = createSpriteAtlas({ initialSize: 16 });
    expect(textureAtlas.add(spriteImage)).toEqual([]);
    const { size: dimension, data: testData } = textureAtlas.image();
    for (const image of itemIndex.values()) {
      const sample = textureAtlas.get(image.id)!;
      expect(sample.image).toBe(image);
      for (let pixelY = 0; pixelY < image.height; pixelY++)
        for (let pixelX = 0; pixelX < image.width; pixelX++) {
          const at = ((sample.y + pixelY) * dimension + sample.x + pixelX) * 4;
          expect([...testData.subarray(at, at + 4)]).toEqual([
            image.x + pixelX,
            image.y + pixelY,
            7,
            255,
          ]);
        }
    }
    expect(textureAtlas.add(spriteImage)).toEqual([]);
  });
});

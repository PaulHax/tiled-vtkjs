import {
  GLYPH_BORDER,
  type Glyph,
  type GlyphMetrics,
} from "../symbols/glyphPbf";
import { createAtlasTexture } from "./atlasTexture";

/** The rectangle includes distance-field padding. */
export type GlyphAtlasEntry = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  metrics: GlyphMetrics;
}>;

export type GlyphAtlasOptions = {
  readonly initialSize?: number;
  readonly maxSize?: number;
};

/** All fonts share an r8unorm atlas. */
export const createGlyphAtlas = (settings: GlyphAtlasOptions = {}) => {
  const {
    insert: addEntry,
    clear,
    ...atlas
  } = createAtlasTexture({
    format: "r8unorm",
    initialSize: settings.initialSize ?? 1024,
    maxSize: settings.maxSize ?? 4096,
    label: "vector glyph atlas",
  });
  const items = new Map<string, Map<number, GlyphAtlasEntry>>();
  return {
    ...atlas,
    /** Pack uncached glyphs and return the overflow. */
    add(fontstack: string, fontGlyphs: Iterable<Glyph>): Glyph[] {
      let stack = items.get(fontstack);
      if (!stack) items.set(fontstack, (stack = new Map()));
      const overflow: Glyph[] = [];
      for (const fontGlyph of fontGlyphs) {
        if (stack.has(fontGlyph.id)) continue;
        const { metrics: measurements, bitmap: imageBitmap } = fontGlyph;
        if (!measurements.width || !measurements.height) {
          stack.set(fontGlyph.id, {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            metrics: measurements,
          });
          continue;
        }
        const width = measurements.width + 2 * GLYPH_BORDER;
        const height = measurements.height + 2 * GLYPH_BORDER;
        const location = addEntry(width, height, imageBitmap);
        if (!location) {
          overflow.push(fontGlyph);
          continue;
        }
        stack.set(fontGlyph.id, {
          ...location,
          width,
          height,
          metrics: measurements,
        });
      }
      return overflow;
    },
    get: (fontstack: string, charCode: number): GlyphAtlasEntry | undefined =>
      items.get(fontstack)?.get(charCode),
    clear() {
      items.clear();
      clear();
    },
  };
};

export type GlyphAtlas = ReturnType<typeof createGlyphAtlas>;

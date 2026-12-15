import {
  glyphRange,
  glyphRangeName,
  parseGlyphPbf,
  type Glyph,
} from "./glyphPbf";

export type GlyphFetch = (
  href: string,
  init: { readonly signal: AbortSignal },
) => Promise<Response>;

export type GlyphRangesOptions = Readonly<{
  /** Template with {fontstack} and {range} placeholders. */
  url: string;
  fetch: GlyphFetch;
  /** Failures persist for the life of this cache. */
  onError?: (cause: unknown) => void;
  /** Called once the cache holds the result. */
  onRange?: (fontstack: string, fontGlyphs: readonly Glyph[]) => void;
}>;

export type GlyphRangeState = "absent" | "loading" | "loaded" | "failed";

type Range = {
  state: GlyphRangeState;
  readonly settled: Promise<void>;
};

/**
 * Cache successes and failures by stack and block of 256 code points. On 204 or 404,
 * take each glyph from the first font that supplies it.
 */
export const createGlyphRanges = (settings: GlyphRangesOptions) => {
  const { url: href, fetch, onError, onRange } = settings;
  const controller = new AbortController();
  const intervals = new Map<string, Range>();
  const fontGlyphs = new Map<string, Map<number, Glyph>>();

  const rangeKey = (fontstack: string, interval: number) =>
    fontstack + "\n" + interval;

  const loadRange = async (
    fontstack: string,
    interval: number,
  ): Promise<Glyph[] | undefined> => {
    const location = href
      .replace("{fontstack}", fontstack)
      .replace("{range}", glyphRangeName(interval));
    const response = await fetch(location, { signal: controller.signal });
    if (response.status === 404 || response.status === 204) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Glyph fetch returned status " + response.status);
    }
    return parseGlyphPbf(await response.arrayBuffer());
  };

  const pendingRequest = async (fontstack: string, interval: number) => {
    const combined = await loadRange(fontstack, interval);
    const fontStacks = fontstack.split(",");
    if (combined !== undefined || fontStacks.length < 2) return combined ?? [];
    const fontRanges = await Promise.all(
      fontStacks.map((font) => loadRange(font, interval)),
    );
    const joined = new Map<number, Glyph>();
    for (const glyphs of fontRanges)
      for (const fontGlyph of glyphs ?? [])
        if (!joined.has(fontGlyph.id)) joined.set(fontGlyph.id, fontGlyph);
    return [...joined.values()];
  };

  const start = (fontstack: string, interval: number): Range => {
    const lookupKey = rangeKey(fontstack, interval);
    const existing = intervals.get(lookupKey);
    if (existing) return existing;
    const item: Range = {
      state: "loading",
      settled: pendingRequest(fontstack, interval).then(
        (parsedData) => {
          if (controller.signal.aborted) return;
          let stack = fontGlyphs.get(fontstack);
          if (!stack) fontGlyphs.set(fontstack, (stack = new Map()));
          for (const fontGlyph of parsedData)
            stack.set(fontGlyph.id, fontGlyph);
          item.state = "loaded";
          onRange?.(fontstack, parsedData);
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          item.state = "failed";
          onError?.(cause);
        },
      ),
    };
    intervals.set(lookupKey, item);
    return item;
  };

  return {
    /** Resolve after every request settles. */
    load(fontstack: string, charCodes: Iterable<number>): Promise<void> {
      if (controller.signal.aborted)
        return Promise.reject(new Error("Glyph cache disposed"));
      const requestedRanges = new Set<number>();
      for (const codePoint of charCodes)
        requestedRanges.add(glyphRange(codePoint));
      return Promise.all(
        [...requestedRanges].map((range) => start(fontstack, range).settled),
      ).then(() => undefined);
    },
    glyph: (fontstack: string, charCode: number): Glyph | undefined =>
      fontGlyphs.get(fontstack)?.get(charCode),
    state: (fontstack: string, interval: number): GlyphRangeState =>
      intervals.get(rangeKey(fontstack, interval))?.state ?? "absent",
    /** Return glyphs by stack to rebuild the atlas. */
    entries: (): IterableIterator<[string, ReadonlyMap<number, Glyph>]> =>
      fontGlyphs.entries(),
    dispose() {
      controller.abort();
      intervals.clear();
      fontGlyphs.clear();
    },
  };
};

export type GlyphRanges = ReturnType<typeof createGlyphRanges>;

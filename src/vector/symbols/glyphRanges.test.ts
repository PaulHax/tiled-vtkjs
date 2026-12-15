import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { createGlyphRanges, type GlyphFetch } from "./glyphRanges";

const samples = resolve(
  import.meta.dirname,
  "../../../test/fixtures/vector/glyphs",
);
const URL_TEMPLATE = "https://fonts.example/{fontstack}/{range}.pbf";
const FONT_STACK = "Synthetic Sans Regular";

const httpServer = (status: (href: string) => number = () => 200) => {
  const tileRequests: string[] = [];
  const fetch: GlyphFetch = async (href) => {
    tileRequests.push(href);
    const code = status(href);
    if (code !== 200) return new Response(null, { status: code });
    const filePath = decodeURIComponent(new URL(href).pathname).slice(1);
    try {
      return new Response(readFileSync(resolve(samples, filePath)));
    } catch {
      return new Response(null, { status: 404 });
    }
  };
  return { fetch, requests: tileRequests };
};

const charCodes = (content: string) =>
  [...content].map((c) => c.codePointAt(0)!);

describe("createGlyphRanges", () => {
  it("fetches each range once", async () => {
    const { fetch, requests: tileRequests } = httpServer();
    const added: number[][] = [];
    const intervals = createGlyphRanges({
      url: URL_TEMPLATE,
      fetch,
      onRange: (_, fontGlyphs) =>
        added.push(fontGlyphs.map(({ id: identifier }) => identifier)),
    });
    await intervals.load(FONT_STACK, charCodes("AБ aЖ"));
    expect(tileRequests.map((href) => decodeURIComponent(href)).sort()).toEqual(
      [
        "https://fonts.example/Synthetic Sans Regular/0-255.pbf",
        "https://fonts.example/Synthetic Sans Regular/1024-1279.pbf",
      ],
    );
    expect(intervals.glyph(FONT_STACK, 65)?.metrics.advance).toBe(14);
    expect(intervals.glyph(FONT_STACK, 1046)?.metrics.width).toBe(19);
    expect(intervals.glyph(FONT_STACK, 66)?.id).toBe(66);
    expect(intervals.glyph(FONT_STACK, 67)).toBeUndefined();
    expect(intervals.glyph("Other Font", 65)).toBeUndefined();
    expect(intervals.state(FONT_STACK, 0)).toBe("loaded");
    expect(intervals.state(FONT_STACK, 1)).toBe("absent");
    expect(added.flat().sort((first, second) => first - second)).toEqual([
      32, 46, 65, 66, 79, 97, 106, 1041, 1046, 1054,
    ]);

    await intervals.load(FONT_STACK, charCodes("BOj"));
    expect(tileRequests.length).toBe(2);
    expect(
      [...intervals.entries()].map(([font, fontGlyphs]) => [
        font,
        fontGlyphs.size,
      ]),
    ).toEqual([[FONT_STACK, 10]]);
  });

  it("tries fallback fonts in order", async () => {
    const { fetch, requests: tileRequests } = httpServer();
    const intervals = createGlyphRanges({ url: URL_TEMPLATE, fetch });
    const stack = "Missing Font," + FONT_STACK + ",Synthetic Sans Bold";
    await intervals.load(stack, charCodes("AБ"));
    expect(
      tileRequests
        .map((href) => decodeURIComponent(href))
        .filter((href) => href.endsWith("/0-255.pbf")),
    ).toEqual([
      "https://fonts.example/" + stack + "/0-255.pbf",
      "https://fonts.example/Missing Font/0-255.pbf",
      "https://fonts.example/" + FONT_STACK + "/0-255.pbf",
      "https://fonts.example/Synthetic Sans Bold/0-255.pbf",
    ]);
    expect(intervals.glyph(stack, 65)?.metrics.advance).toBe(14);
    expect(intervals.glyph(stack, 1046)?.metrics.width).toBe(19);
    expect(intervals.state(stack, 0)).toBe("loaded");
  });

  it("separates missing ranges from request errors", async () => {
    const { fetch } = httpServer((href) =>
      href.includes("1024-1279") ? 500 : 200,
    );
    const reportedErrors: unknown[] = [];
    const intervals = createGlyphRanges({
      url: URL_TEMPLATE,
      fetch,
      onError: (cause) => reportedErrors.push(cause),
    });
    await intervals.load(FONT_STACK, [0x1f600, 1046, 65]);
    expect(intervals.state(FONT_STACK, 0x1f600 >> 8)).toBe("loaded");
    expect(intervals.glyph(FONT_STACK, 0x1f600)).toBeUndefined();
    expect(intervals.state(FONT_STACK, 4)).toBe("failed");
    expect(String(reportedErrors[0])).toContain("status 500");
    expect(intervals.glyph(FONT_STACK, 65)).toBeDefined();
  });

  it("finishes a load after a parse error", async () => {
    const reportedErrors: unknown[] = [];
    const intervals = createGlyphRanges({
      url: URL_TEMPLATE,
      fetch: async () => new Response(new Uint8Array([0x0a, 0x7f])),
      onError: (cause) => reportedErrors.push(cause),
    });
    await intervals.load(FONT_STACK, [65]);
    expect(intervals.state(FONT_STACK, 0)).toBe("failed");
    expect((reportedErrors[0] as Error).name).toBe("GlyphFormatError");
  });

  it("aborts outstanding requests on disposal", async () => {
    const abortSignals: AbortSignal[] = [];
    const intervals = createGlyphRanges({
      url: URL_TEMPLATE,
      fetch: (_, { signal: abortSignal }) => {
        abortSignals.push(abortSignal);
        return new Promise((_, fail) =>
          abortSignal.addEventListener("abort", () => fail(abortSignal.reason)),
        );
      },
    });
    const pendingLoad = intervals.load(FONT_STACK, [65]);
    intervals.dispose();
    await pendingLoad;
    expect(abortSignals[0]!.aborted).toBe(true);
    expect(intervals.glyph(FONT_STACK, 65)).toBeUndefined();
    await expect(intervals.load(FONT_STACK, [65])).rejects.toThrow("disposed");
  });
});

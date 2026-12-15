import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { parseGlyphPbf, type Glyph } from "../../src/vector/symbols/glyphPbf";
import {
  parseSpriteIndex,
  premultiplyRgba,
} from "../../src/vector/symbols/sprite";
import { collectPageFailures } from "./browserSession";
import { openFixturePage, type FixturePage } from "./fixturePage";

const FIXTURE_ROOT = resolve("test/fixtures/vector");
const FONT_STACK = "Synthetic Sans Regular";
const SPRITE_HOST = [160, 0] as const;

type Rectangle = readonly [number, number, number, number];
type AtlasSnapshot = {
  phase: number;
  glyphSize: number;
  spriteSize: number;
  glyphEntries: Record<string, Rectangle>;
  spriteEntries: Record<string, Rectangle>;
  readback: boolean;
  residentBytes: number;
};

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "vector-atlas-browser",
    entry: "test/browser/vectorAtlasPage.ts",
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}canvas{display:block;width:192px;height:128px}</style><canvas width="192" height="128"></canvas><output id="status"></output><button id="continue" disabled>Continue</button><script type="module" src="./fixture.js"></script>',
    },
    at: "/",
    mounts: { "/vector": FIXTURE_ROOT },
  });
}, 120_000);

afterAll(() => servedPage?.close());

const fontGlyphs = new Map<number, Glyph>(
  (
    await Promise.all(
      ["0-255.pbf", "1024-1279.pbf"].map(async (fieldName) =>
        parseGlyphPbf(
          await readFile(
            resolve(FIXTURE_ROOT, "glyphs", FONT_STACK, fieldName),
          ),
        ),
      ),
    )
  )
    .flat()
    .map((fontGlyph) => [fontGlyph.id, fontGlyph]),
);

const canvasPixels = async (tab: Page) => {
  const encodedImage = await tab.locator("canvas").screenshot();
  const { data: testData, info } = await sharp(encodedImage)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([192, 128]);
  return (x: number, y: number) => {
    const pixelOffset = (y * info.width + x) * 3;
    return [
      testData[pixelOffset]!,
      testData[pixelOffset + 1]!,
      testData[pixelOffset + 2]!,
    ];
  };
};

const waitForPhase = async (page: Page, number: number) => {
  const statusElement = page.locator("#status");
  await page
    .locator("#status", {
      hasText: new RegExp("phase " + number + " drawn|error"),
    })
    .waitFor();
  expect(await statusElement.textContent()).toBe("phase " + number + " drawn");
  const snapshot = JSON.parse(
    (await statusElement.getAttribute("data-atlas"))!,
  ) as AtlasSnapshot;
  expect(snapshot.phase).toBe(number);
  return { state: snapshot, pixel: await canvasPixels(page) };
};

const maxGlyphError = (
  pixel: (pixelX: number, pixelY: number) => number[],
  items: Record<string, Rectangle>,
) => {
  let maxError = 0;
  for (const [identifier, [x, y, width, height]] of Object.entries(items)) {
    const { bitmap: imageBitmap } = fontGlyphs.get(Number(identifier))!;
    for (let currentRow = 0; currentRow < height; currentRow++)
      for (let col = 0; col < width; col++)
        for (const component of pixel(x + col, y + currentRow))
          maxError = Math.max(
            maxError,
            Math.abs(component - imageBitmap[currentRow * width + col]!),
          );
  }
  return maxError;
};

it("recovers grown sprite and glyph atlases on a new device", async () => {
  const tab = await servedPage!.browser.newPage();
  const issues = collectPageFailures(tab);
  try {
    await tab.goto(servedPage!.url());

    const firstItem = await waitForPhase(tab, 1);
    expect(firstItem.state.glyphSize).toBe(32);
    expect(Object.keys(firstItem.state.glyphEntries)).toEqual(["32", "46"]);
    expect(firstItem.state.readback).toBe(true);
    expect(
      maxGlyphError(firstItem.pixel, firstItem.state.glyphEntries),
    ).toBeLessThanOrEqual(2);
    expect(firstItem.pixel(40, 40)).toEqual([0, 0, 0]);
    await tab.getByRole("button", { name: "Continue" }).click();

    const nextValue = await waitForPhase(tab, 2);
    expect(nextValue.state.glyphSize).toBe(128);
    expect(nextValue.state.spriteSize).toBe(32);
    expect(Object.keys(nextValue.state.glyphEntries)).toHaveLength(
      fontGlyphs.size,
    );
    expect(nextValue.state.glyphEntries["46"]).toEqual(
      firstItem.state.glyphEntries["46"],
    );
    expect(nextValue.state.readback).toBe(true);
    expect(
      maxGlyphError(nextValue.pixel, nextValue.state.glyphEntries),
    ).toBeLessThanOrEqual(2);
    expect(nextValue.state.residentBytes).toBe(128 * 128 + 32 * 32 * 4);

    const itemIndex = parseSpriteIndex(
      JSON.parse(
        await readFile(resolve(FIXTURE_ROOT, "sprite/sprite.json"), "utf8"),
      ),
    );
    const spriteSheet = await sharp(resolve(FIXTURE_ROOT, "sprite/sprite.png"))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const premultiplied = premultiplyRgba(new Uint8Array(spriteSheet.data));
    let spriteFailure = 0;
    for (const [identifier, [x, y, width, height]] of Object.entries(
      nextValue.state.spriteEntries,
    )) {
      const image = itemIndex.get(identifier)!;
      expect([width, height]).toEqual([image.width, image.height]);
      for (let currentRow = 0; currentRow < height; currentRow++)
        for (let col = 0; col < width; col++) {
          const pixelOffset =
            ((image.y + currentRow) * spriteSheet.info.width + image.x + col) *
            4;
          const visible = nextValue.pixel(
            SPRITE_HOST[0] + x + col,
            SPRITE_HOST[1] + y + currentRow,
          );
          for (let component = 0; component < 3; component++)
            spriteFailure = Math.max(
              spriteFailure,
              Math.abs(
                visible[component]! - premultiplied[pixelOffset + component]!,
              ),
            );
        }
    }
    expect(Object.keys(nextValue.state.spriteEntries)).toHaveLength(3);
    expect(spriteFailure).toBeLessThanOrEqual(2);
    await tab.getByRole("button", { name: "Continue" }).click();

    const third = await waitForPhase(tab, 3);
    expect(third.state).toEqual({ ...nextValue.state, phase: 3 });
    for (let y = 0; y < 128; y++)
      for (let x = 0; x < 192; x++)
        if (third.pixel(x, y).join() !== nextValue.pixel(x, y).join())
          throw new Error(
            `Pixel changed after device recovery at (${x}, ${y})`,
          );
    expect(issues).toEqual([]);
  } finally {
    await tab.close();
  }
});

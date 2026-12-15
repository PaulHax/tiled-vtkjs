import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { openFixturePage, type FixturePage } from "./fixturePage";
import { CITY, NEIGHBOURHOOD, VIEWPORT, screenOf } from "./cartoSceneFixture";

const [viewportWidth, viewportHeight] = VIEWPORT;
const dumpDirectory = process.env.TILED_VTKJS_VECTOR_PIXEL_DUMP;

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "carto-scene",
    entry: "test/browser/cartoScenePage.ts",
    html: {
      "index.html": `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}canvas{display:block;width:${viewportWidth}px;height:${viewportHeight}px}</style>
<canvas></canvas>
<script type="module" src="./fixture.js"></script>`,
    },
    at: "/",
    mounts: { "/vector": resolve("test/fixtures/vector") },
  });
}, 180_000);

afterAll(() => servedPage?.close());

type PixelRgb = readonly [number, number, number];

it("tints CARTO SDF icons and draws missing letters from a fallback font", async () => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  const reportedErrors: string[] = [];
  tab.on("pageerror", (cause) => reportedErrors.push(cause.message));
  try {
    await tab.goto(servedPage!.url("index.html"));
    await tab
      .locator('body:is([data-status="ready"],[data-error])')
      .waitFor({ state: "attached" });
    const responseBody = tab.locator("body");
    expect(await responseBody.getAttribute("data-error")).toBeNull();
    expect(
      JSON.parse((await responseBody.getAttribute("data-unsupported"))!),
    ).toEqual([]);
    expect(
      JSON.parse((await responseBody.getAttribute("data-attributions"))!),
    ).toEqual([
      {
        text: "Synthetic CARTO Schema",
        url: "https://synthetic.invalid/carto",
      },
      { text: "© Fixture Data" },
    ]);
    const encodedImage = await tab.locator("canvas").screenshot();
    if (dumpDirectory) {
      await mkdir(dumpDirectory, { recursive: true });
      await writeFile(resolve(dumpDirectory, "carto-scene.png"), encodedImage);
    }
    const rawData = await sharp(encodedImage).removeAlpha().raw().toBuffer();
    const at = (x: number, y: number): PixelRgb => {
      const itemIndex = 3 * (Math.round(y) * viewportWidth + Math.round(x));
      return [
        rawData[itemIndex]!,
        rawData[itemIndex + 1]!,
        rawData[itemIndex + 2]!,
      ];
    };

    // A black sprite isolates the icon-color tint.
    const dot = screenOf(CITY);
    const [r, g, second] = at(dot.x, dot.y);
    expect(r).toBeGreaterThan(170);
    expect(g).toBeLessThan(110);
    expect(second).toBeLessThan(100);
    const contour = Array.from({ length: 16 }, (_, itemIndex) => {
      const angle = (itemIndex / 16) * 2 * Math.PI;
      return at(dot.x + 5.5 * Math.cos(angle), dot.y + 5.5 * Math.sin(angle));
    });
    expect(
      contour.filter((color) => color.every((sample) => sample >= 242)).length,
    ).toBeGreaterThanOrEqual(10);

    // Uppercase letters require a fallback font.
    const caption = screenOf(NEIGHBOURHOOD);
    let ink = 0;
    for (let deltaY = -14; deltaY <= 14; deltaY++)
      for (let deltaX = -40; deltaX <= 40; deltaX++)
        if (at(caption.x + deltaX, caption.y + deltaY)[0] < 200) ink++;
    expect(ink).toBeGreaterThan(20);
    expect(reportedErrors).toEqual([]);
  } finally {
    await tab.close();
  }
});

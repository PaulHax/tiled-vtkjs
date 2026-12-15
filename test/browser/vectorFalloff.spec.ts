import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  canvasFixture,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";

const viewportWidth = 320;
const viewportHeight = 240;

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "vector-falloff",
    entry: "test/browser/vectorFalloffPage.ts",
    html: {
      "index.html": canvasFixture(viewportWidth, viewportHeight),
    },
    at: "/",
  });
}, 180_000);

afterAll(() => servedPage?.close());

const dumpDirectory = process.env.TILED_VTKJS_VECTOR_PIXEL_DUMP;

const sceneView = async (falloff: number) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  const requested = new Set<string>();
  try {
    // Empty content exposes only the background at each zoom.
    await tab.route("**/tiles/**", (intercept) => {
      requested.add(new URL(intercept.request().url()).pathname);
      return intercept.fulfill({
        body: Buffer.alloc(0),
        contentType: "application/x-protobuf",
      });
    });
    await tab.goto(servedPage!.url(`index.html?falloff=${falloff}`));
    await tab
      .locator(`body:is([data-status="settled"],[data-error])`)
      .waitFor({ state: "attached" });
    expect(await tab.locator("body").getAttribute("data-error")).toBeNull();
    const encodedImage = await tab.locator("canvas").screenshot();
    if (dumpDirectory)
      await writeFile(
        resolve(dumpDirectory, `falloff-${falloff}.png`),
        encodedImage,
      );
    const rawData = await sharp(encodedImage).removeAlpha().raw().toBuffer();
    const lookup = (pixelX: number, pixelY: number) => {
      const itemIndex = 3 * (pixelY * viewportWidth + pixelX);
      return [
        rawData[itemIndex]!,
        rawData[itemIndex + 1]!,
        rawData[itemIndex + 2]!,
      ] as const;
    };
    return { requested, at: lookup };
  } finally {
    await tab.close();
  }
};

it("styles distant terrain by projected scale while reducing tile count", async () => {
  const exact = await sceneView(0);
  const falling = await sceneView(1.65);

  const interiors = (sample: typeof exact) => {
    let total = 0;
    for (let pixelY = 0; pixelY < viewportHeight; pixelY += 2)
      for (let pixelX = 0; pixelX < viewportWidth; pixelX += 2) {
        const [, g, second] = sample.at(pixelX, pixelY);
        if (g > 8 || second > 8) total += 1;
      }
    return total;
  };
  expect(interiors(exact)).toBe(0);
  expect(interiors(falling)).toBe(0);

  expect(falling.requested.size).toBeLessThan(exact.requested.size);

  // Use the closest ground under each image for style zoom.
  const zoomLevel = (sample: typeof exact, y: number) =>
    sample.at(viewportWidth / 2, y)[0] / 10;
  expect(zoomLevel(exact, 4)).toBeLessThan(
    zoomLevel(exact, viewportHeight - 4),
  );
  for (let pixelY = 4; pixelY < viewportHeight; pixelY += 12)
    expect(
      Math.abs(zoomLevel(falling, pixelY) - zoomLevel(exact, pixelY)),
      `row ${pixelY}`,
    ).toBeLessThanOrEqual(0.75);
});

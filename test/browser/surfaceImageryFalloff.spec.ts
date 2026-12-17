import { levelColor } from "./surfaceTiles";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  SURFACE_FIXTURE_HTML,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "surface-imagery-falloff",
    entry: "test/browser/surfaceImageryFalloffPage.ts",
    html: {
      "index.html": SURFACE_FIXTURE_HTML,
    },
  });
});

afterAll(() => servedPage?.close());

const solid = (dimension: number, [r, g, b]: readonly number[]) =>
  sharp({
    create: {
      width: dimension,
      height: dimension,
      channels: 3,
      background: { r, g, b },
    },
  })
    .png()
    .toBuffer();

// A 10 m height step identifies each level.
const levelTerrain = (zoomLevel: number) => {
  const value = 32768 + 10 * zoomLevel;
  return sharp(
    Buffer.alloc(32 * 32 * 3).fill(Buffer.from([value >> 8, value & 255, 0])),
    {
      raw: { width: 32, height: 32, channels: 3 },
    },
  )
    .png()
    .toBuffer();
};

const imageZoom = (url: string) => Number(new URL(url).pathname.split("/")[2]);
const levels = Array.from({ length: 16 }, (_, zoom) => levelColor(zoom).join());
const farZoom = (sample: Awaited<ReturnType<typeof sceneView>>) =>
  levels.indexOf(sample.at(96, 40).join());

const sceneView = async (falloff: number, history = "direct", params = "") => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 192, height: 128 },
  });
  const requested: string[] = [];
  try {
    await tab.route("**/terrain/**", async (intercept) => {
      const href = intercept.request().url();
      requested.push(new URL(href).pathname);
      await intercept.fulfill({
        body: await levelTerrain(history === "reverse" ? 0 : imageZoom(href)),
        contentType: "image/png",
      });
    });
    await tab.route("**/imagery/**", async (intercept) => {
      const href = intercept.request().url();
      requested.push(new URL(href).pathname);
      await intercept.fulfill({
        body: await solid(64, levelColor(imageZoom(href))),
        contentType: "image/png",
      });
    });
    await tab.goto(
      `${servedPage!.server.origin}/fixture/index.html?falloff=${falloff}&history=${history}${params}`,
    );
    const responseBody = tab.locator("body");
    await tab
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    const cause = await responseBody.getAttribute("data-error");
    if (cause) throw new Error(cause);
    const {
      shots,
      width,
      rgba: pixelColor,
      heights,
    } = JSON.parse((await responseBody.getAttribute("data-result"))!);
    const pixelData = Buffer.from(pixelColor, "base64");
    const lookup = (pixelX: number, pixelY: number) => {
      const cursor = 4 * (pixelY * width + pixelX);
      return [...pixelData.subarray(cursor, cursor + 3)];
    };
    return {
      shots: shots as number[][],
      requested,
      pixels: pixelData,
      at: lookup,
      heights: heights as (number | null)[],
    };
  } finally {
    await tab.close();
  }
};

it("coarsens far imagery without reducing terrain detail", async () => {
  const exact = await sceneView(0);
  const falling = await sceneView(1.65);
  const imageryLayer = (paths: readonly string[]) =>
    paths.filter((filePath) => filePath.startsWith("/imagery/")).length;

  expect(new Set(exact.heights).size).toBeGreaterThan(2);
  expect(falling.heights).toEqual(exact.heights);
  expect(imageryLayer(falling.requested)).toBeLessThan(
    imageryLayer(exact.requested),
  );

  expect(falling.at(96, 64)).toEqual(exact.at(96, 64));
  expect(falling.at(96, 124)).toEqual(exact.at(96, 124));
  expect(farZoom(exact)).toBeGreaterThan(0);
  expect(farZoom(falling)).toBeGreaterThan(0);
  expect(farZoom(falling)).toBeLessThan(farZoom(exact));
});

it("produces the same final pixels from different approaches", async () => {
  const direct = await sceneView(1.65);
  for (const history of ["zoom", "pan"]) {
    const other = await sceneView(1.65, history);
    expect(other.pixels.equals(direct.pixels), history).toBe(true);
  }
});

it("keeps horizon imagery above the zoom floor", async () => {
  const exact = farZoom(await sceneView(0));
  expect(farZoom(await sceneView(1.65))).toBeLessThan(exact);
  const clamped = await sceneView(1.65, "direct", `&minZoom=${exact}`);
  expect(farZoom(clamped)).toBe(exact);
});

it("retains foreground detail through a pan and immediate reversal", async () => {
  const { shots } = await sceneView(1.65, "reverse");
  const detail = shots.map((pixel) => levels.indexOf(pixel.join()));
  expect(detail).toEqual([15, 15, 15]);
});

import { waitForStatus, sendEvent } from "./pageEvents";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  canvasFixture,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";

const viewportWidth = 320;
const viewportHeight = 240;
const WATER_RGB = [0x30, 0x70, 0xd0] as const;
const LAND_RGB = [0xf2, 0xef, 0xe9] as const;
const ROAD_RGB = [0xe0, 0x20, 0x20] as const;
const RASTER_RGB = [20, 160, 60] as const;

const TEST_TILE = { z: 14, x: 2621, y: 6331 };
const VIEW_CENTER = { u: 1350, v: 2600 };

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "vector-imagery-scene",
    entry: "test/browser/vectorImageryScenePage.ts",
    html: {
      "index.html": canvasFixture(viewportWidth, viewportHeight),
    },
    at: "/",
    files: {
      [`/tiles/${TEST_TILE.z}/${TEST_TILE.x}/${TEST_TILE.y}.mvt`]: resolve(
        "test/fixtures/vector/omt-z14.mvt",
      ),
    },
  });
}, 180_000);

afterAll(() => servedPage?.close());

const openViewer = async (mode: string) => {
  const page = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  const encodedImage = await sharp({
    create: {
      width: 256,
      height: 256,
      channels: 4,
      background: {
        r: RASTER_RGB[0],
        g: RASTER_RGB[1],
        b: RASTER_RGB[2],
        alpha: mode === "under" ? 0.5 : 1,
      },
    },
  })
    .png()
    .toBuffer();
  await page.route("**/raster/**", (intercept) =>
    intercept.fulfill({ body: encodedImage, contentType: "image/png" }),
  );
  await page.goto(servedPage!.url(`index.html?mode=${mode}`));
  return page;
};

const dumpDirectory = process.env.TILED_VTKJS_VECTOR_PIXEL_DUMP;
let captureIndex = 0;

const readFrame = async (tab: Page) => {
  const encodedImage = await tab.locator("canvas").screenshot();
  if (dumpDirectory)
    await writeFile(
      resolve(dumpDirectory, `scene-${captureIndex++}.png`),
      encodedImage,
    );
  return sharp(encodedImage).removeAlpha().raw().toBuffer();
};

type Pixels = Awaited<ReturnType<typeof readFrame>>;

const at = (rawData: Pixels, pixelX: number, pixelY: number) => {
  const itemIndex =
    3 * (Math.round(pixelY) * viewportWidth + Math.round(pixelX));
  return [
    rawData[itemIndex]!,
    rawData[itemIndex + 1]!,
    rawData[itemIndex + 2]!,
  ] as const;
};

const near = (
  shade: readonly number[],
  expectedValue: readonly number[],
  tolerance = 8,
) =>
  shade.every(
    (value, itemIndex) =>
      Math.abs(value - expectedValue[itemIndex]!) <= tolerance,
  );

const screenPoint = (u: number, v: number, cameraHeight: number) => {
  const lat = Math.atan(
    Math.sinh(
      Math.PI *
        (1 - (2 * (TEST_TILE.y + VIEW_CENTER.v / 4096)) / 2 ** TEST_TILE.z),
    ),
  );
  const tileSpanMetres =
    (2 * Math.PI * 6_378_137 * Math.cos(lat)) / 2 ** TEST_TILE.z;
  const pixelSizeMetres =
    (2 * cameraHeight * Math.tan(Math.PI / 6)) / viewportHeight;
  const scaleFactor = tileSpanMetres / 4096 / pixelSizeMetres;
  return {
    x: viewportWidth / 2 + (u - VIEW_CENTER.u) * scaleFactor,
    y: viewportHeight / 2 + (v - VIEW_CENTER.v) * scaleFactor,
  };
};

const surrounding = (
  rawData: Pixels,
  { x, y }: { x: number; y: number },
  shade: readonly number[],
  radius = 4,
) => {
  for (let deltaY = -radius; deltaY <= radius; deltaY++)
    for (let deltaX = -radius; deltaX <= radius; deltaX++)
      if (near(at(rawData, x + deltaX, y + deltaY), shade)) return true;
  return false;
};

const sample = (rawData: Pixels, position: { x: number; y: number }) =>
  at(rawData, position.x, position.y);

it("recovers overzoomed roads, water and land on a new device", async () => {
  const tab = await openViewer("basemap");
  try {
    await waitForStatus(tab, "far");
    const far = await readFrame(tab);
    expect(
      JSON.parse(
        (await tab.locator("body").getAttribute("data-attributions"))!,
      ),
    ).toEqual([
      { text: "Synthetic Tiles", url: "https://synthetic.invalid/" },
      { text: "© Fixture Data" },
    ]);
    expect(
      JSON.parse((await tab.locator("body").getAttribute("data-unsupported"))!),
    ).toEqual([expect.stringMatching(/^layers\[2\]\.paint\.line-blur: /)]);
    expect(sample(far, screenPoint(900, 2300, 600))).toSatisfy((color) =>
      near(color as number[], WATER_RGB),
    );
    expect(sample(far, screenPoint(2100, 3050, 600))).toSatisfy((color) =>
      near(color as number[], LAND_RGB),
    );
    expect(surrounding(far, screenPoint(1450, 2900, 600), ROAD_RGB)).toBe(true);
    expect(surrounding(far, screenPoint(1450, 2300, 600), ROAD_RGB)).toBe(true);

    // The 60 m camera height adds about four overzoom levels.
    await sendEvent(tab, "zoom-in");
    await waitForStatus(tab, "near");
    const dispose = await readFrame(tab);
    expect(sample(dispose, screenPoint(1385, 2550, 60))).toSatisfy((color) =>
      near(color as number[], WATER_RGB),
    );
    expect(sample(dispose, screenPoint(1415, 2550, 60))).toSatisfy((color) =>
      near(color as number[], LAND_RGB),
    );
    expect(sample(dispose, screenPoint(1300, 2560, 60))).toSatisfy((color) =>
      near(color as number[], WATER_RGB),
    );

    await sendEvent(tab, "lose-device");
    await waitForStatus(tab, "recovered");
    const recovered = await readFrame(tab);
    let pixelDifference = 0;
    for (let index = 0; index < dispose.length; index += 3)
      if (
        !near(
          [recovered[index]!, recovered[index + 1]!, recovered[index + 2]!],
          [dispose[index]!, dispose[index + 1]!, dispose[index + 2]!],
          2,
        )
      )
        pixelDifference++;
    expect(pixelDifference).toBe(0);
  } finally {
    await tab.close();
  }
});

it("shows raster tiles through transparent vector regions", async () => {
  const page = await openViewer("over");
  try {
    await waitForStatus(page, "far");
    const rawData = await readFrame(page);
    expect(sample(rawData, screenPoint(900, 2300, 600))).toSatisfy((color) =>
      near(color as number[], WATER_RGB),
    );
    expect(sample(rawData, screenPoint(2100, 3050, 600))).toSatisfy((color) =>
      near(color as number[], RASTER_RGB),
    );
    expect(surrounding(rawData, screenPoint(1450, 2900, 600), ROAD_RGB)).toBe(
      true,
    );
  } finally {
    await page.close();
  }
});

it("overlays translucent imagery on vector content", async () => {
  const page = await openViewer("under");
  try {
    await waitForStatus(page, "far");
    const rawData = await readFrame(page);
    const mix = (shade: readonly number[]) =>
      shade.map((value, itemIndex) => (value + RASTER_RGB[itemIndex]!) / 2);
    expect(sample(rawData, screenPoint(900, 2300, 600))).toSatisfy((color) =>
      near(color as number[], mix(WATER_RGB), 3),
    );
    expect(sample(rawData, screenPoint(2100, 3050, 600))).toSatisfy((color) =>
      near(color as number[], mix(LAND_RGB), 3),
    );
    expect(
      surrounding(rawData, screenPoint(1450, 2900, 600), mix(ROAD_RGB)),
    ).toBe(true);
  } finally {
    await page.close();
  }
});

const roadWidth = (
  rawData: Pixels,
  { x: pixelX, y: pixelY }: { x: number; y: number },
) => {
  const backdrop = at(rawData, pixelX - 14, pixelY)[1];
  let viewportWidth = 0;
  for (let deltaX = -10; deltaX <= 10; deltaX++)
    viewportWidth += Math.min(
      1,
      Math.max(
        0,
        (backdrop - at(rawData, pixelX + deltaX, pixelY)[1]) /
          (backdrop - ROAD_RGB[1]),
      ),
    );
  return viewportWidth;
};

it("keeps strokes the same width as terrain refines", async () => {
  const lineWidths: number[] = [];
  for (const variant of ["basemap", "over"]) {
    const page = await openViewer(variant);
    try {
      await waitForStatus(page, "far");
      lineWidths.push(
        roadWidth(await readFrame(page), screenPoint(1450, 2900, 600)),
      );
    } finally {
      await page.close();
    }
  }
  const [alone, under] = lineWidths;
  expect(alone).toBeGreaterThan(5);
  expect(under).toBeGreaterThan(alone! - 1);
  expect(under).toBeLessThan(alone! + 1);
});

it("keeps strokes the same width at fractional zoom", async () => {
  const tab = await openViewer("basemap");
  try {
    await waitForStatus(tab, "far");
    const lineWidths: number[] = [];
    for (const cameraHeight of [470, 540, 600, 680, 760]) {
      await tab.evaluate((detail) => {
        window.dispatchEvent(new CustomEvent("view", { detail }));
      }, cameraHeight);
      await waitForStatus(tab, "view-" + cameraHeight);
      lineWidths.push(
        roadWidth(await readFrame(tab), screenPoint(1450, 2900, cameraHeight)),
      );
    }
    expect(Math.min(...lineWidths)).toBeGreaterThan(5);
    expect(Math.max(...lineWidths) / Math.min(...lineWidths)).toBeLessThan(
      2 ** 0.25 + 0.05,
    );
  } finally {
    await tab.close();
  }
});

import { elevationTile } from "./surfaceTiles";
import { waitForStatus, sendEvent } from "./pageEvents";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { geodeticFromDegrees } from "../../src/core/ellipsoid";
import { projectToCssPx } from "../../src/core/sceneCamera";
import { createSceneFrame, geodeticToScene } from "../../src/core/sceneFrame";
import {
  canvasFixture,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";
import {
  LABELS,
  ORIGIN,
  VIEWPORT,
  cameraAt,
  lonLatAt,
  northOf,
  ridgeHeight,
} from "./symbolLayerFixture";

const [viewportWidth, viewportHeight] = VIEWPORT;
const REFERENCE_IMAGE = resolve("test/browser/goldens/symbol-layer.png");
const writeReferences = !!process.env.TILED_VTKJS_UPDATE_GOLDENS;
const dumpDirectory = process.env.TILED_VTKJS_VECTOR_PIXEL_DUMP;
const GROUND_HEIGHT = [200, 220, 200] as const;

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "symbol-layer",
    entry: "test/browser/symbolLayerPage.ts",
    html: {
      "index.html": canvasFixture(viewportWidth, viewportHeight, true),
    },
    at: "/",
    mounts: { "/vector": resolve("test/fixtures/vector") },
  });
}, 180_000);

afterAll(() => servedPage?.close());

const openViewer = async (query = "") => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  const imageryLayer = await sharp({
    create: {
      width: 256,
      height: 256,
      channels: 3,
      background: {
        r: GROUND_HEIGHT[0],
        g: GROUND_HEIGHT[1],
        b: GROUND_HEIGHT[2],
      },
    },
  })
    .png()
    .toBuffer();
  await tab.route("**/imagery/**", (intercept) =>
    intercept.fulfill({ body: imageryLayer, contentType: "image/png" }),
  );
  await tab.route("**/dem/**", async (intercept) => {
    const [z, , y] = new URL(intercept.request().url()).pathname
      .replace(/\.png$/, "")
      .split("/")
      .slice(-3)
      .map(Number);
    await intercept.fulfill({
      body: await elevationTile(z!, y!, (lat) => ridgeHeight(northOf(lat))),
      contentType: "image/png",
    });
  });
  await tab.goto(servedPage!.url("index.html") + query);
  return tab;
};

let captureIndex = 0;
const readFrame = async (tab: Page) => {
  const encodedImage = await tab.locator("canvas").screenshot();
  if (dumpDirectory) {
    await mkdir(dumpDirectory, { recursive: true });
    await writeFile(
      resolve(dumpDirectory, `symbol-layer-${captureIndex++}.png`),
      encodedImage,
    );
  }
  return {
    png: encodedImage,
    raw: await sharp(encodedImage).removeAlpha().raw().toBuffer(),
  };
};

type RawPixels = Buffer;
const pixel = (rawData: RawPixels, pixelX: number, pixelY: number) => {
  const itemIndex =
    3 * (Math.round(pixelY) * viewportWidth + Math.round(pixelX));
  return [
    rawData[itemIndex]!,
    rawData[itemIndex + 1]!,
    rawData[itemIndex + 2]!,
  ] as const;
};

const frameState = createSceneFrame(
  geodeticFromDegrees(ORIGIN.lon, ORIGIN.lat, 0),
);
const symbolAnchor = (name: string, camera = cameraAt(1200)) => {
  const caption = LABELS.find((sample) => sample.name === name)!;
  const { lon: longitude, lat: latitude } = lonLatAt(
    caption.east,
    caption.north,
  );
  const position = geodeticToScene(
    frameState,
    geodeticFromDegrees(longitude, latitude, ridgeHeight(caption.north)),
  );
  const [x, y] = projectToCssPx(camera, position)!;
  return { x, y };
};

const total = (
  rawData: RawPixels,
  midpoint: { x: number; y: number },
  radius: number,
  test: (shade: readonly [number, number, number]) => boolean,
) => {
  let match = 0;
  for (let deltaY = -radius; deltaY <= radius; deltaY++)
    for (let deltaX = -radius; deltaX <= radius; deltaX++) {
      const x = Math.round(midpoint.x + deltaX);
      const y = Math.round(midpoint.y + deltaY);
      if (x < 0 || y < 0 || x >= viewportWidth || y >= viewportHeight) continue;
      if (test(pixel(rawData, x, y))) match++;
    }
  return match;
};

const compare = (a: RawPixels, b: RawPixels) => {
  let accumulator = 0;
  let far = 0;
  for (let itemIndex = 0; itemIndex < a.length; itemIndex += 3) {
    let maxError = 0;
    for (let component = 0; component < 3; component++) {
      const difference = Math.abs(
        a[itemIndex + component]! - b[itemIndex + component]!,
      );
      accumulator += difference;
      maxError = Math.max(maxError, difference);
    }
    if (maxError > 32) far++;
  }
  return { mean: accumulator / a.length, farShare: far / (a.length / 3) };
};

/** Mean error must stay below 0.5 with under 0.2% of pixels differing by more than 32. */
const matchesReference = async (
  raw: RawPixels,
  png: Buffer,
  record = false,
) => {
  if (record && writeReferences) {
    await mkdir(dirname(REFERENCE_IMAGE), { recursive: true });
    await writeFile(REFERENCE_IMAGE, png);
  }
  const referenceFrame = await sharp(await readFile(REFERENCE_IMAGE))
    .removeAlpha()
    .raw()
    .toBuffer();
  const { mean, farShare } = compare(raw, referenceFrame);
  expect(mean).toBeLessThan(0.5);
  expect(farShare).toBeLessThan(0.002);
};

it("recovers halos, icons, rotated lines and ridge occlusion on a replacement device", async () => {
  const tab = await openViewer();
  try {
    await waitForStatus(tab, "shown");
    const visibleFrame = await readFrame(tab);
    await matchesReference(visibleFrame.raw, visibleFrame.png, true);

    const isRed = ([r, g, second]: readonly number[]) =>
      r! > 150 && g! < 90 && second! < 90;
    const isBlue = ([r, g, second]: readonly number[]) =>
      second! > 150 && r! < 90 && g! < 110;
    const isDark = ([r, g, second]: readonly number[]) =>
      r! < 80 && g! < 80 && second! < 80;
    const isWhite = ([r, g, second]: readonly number[]) =>
      r! > 245 && g! > 245 && second! > 245;
    expect(total(visibleFrame.raw, symbolAnchor("behind"), 30, isRed)).toBe(0);
    expect(
      total(visibleFrame.raw, symbolAnchor("front"), 30, isBlue),
    ).toBeGreaterThan(20);
    expect(
      total(visibleFrame.raw, symbolAnchor("halo"), 30, isDark),
    ).toBeGreaterThan(20);
    expect(
      total(visibleFrame.raw, symbolAnchor("halo"), 30, isWhite),
    ).toBeGreaterThan(20);

    await sendEvent(tab, "reduce");
    await waitForStatus(tab, "reduced");
    const reduced = await readFrame(tab);
    const halo = symbolAnchor("halo");
    let maxError = 0;
    for (let deltaY = -14; deltaY <= 14; deltaY++)
      for (let deltaX = -40; deltaX <= 40; deltaX++) {
        const a = pixel(visibleFrame.raw, halo.x + deltaX, halo.y + deltaY);
        const second = pixel(reduced.raw, halo.x + deltaX, halo.y + deltaY);
        for (let component = 0; component < 3; component++)
          maxError = Math.max(
            maxError,
            Math.abs(a[component]! - second[component]!),
          );
      }
    expect(maxError).toBeLessThanOrEqual(2);
    await sendEvent(tab, "restore-size");
    await waitForStatus(tab, "restored");

    await sendEvent(tab, "fade");
    await waitForStatus(tab, "half");
    expect(await tab.locator("body").getAttribute("data-fading")).toBe("true");
    const halfSize = await readFrame(tab);
    const front = symbolAnchor("front");
    let maxFadeError = 0;
    let checked = 0;
    for (let deltaY = -14; deltaY <= 14; deltaY++)
      for (let deltaX = -30; deltaX <= 30; deltaX++) {
        const full = pixel(
          visibleFrame.raw,
          front.x + deltaX,
          front.y + deltaY,
        );
        const midway = pixel(halfSize.raw, front.x + deltaX, front.y + deltaY);
        if (!isBlue(full)) continue;
        checked++;
        for (let component = 0; component < 3; component++)
          maxFadeError = Math.max(
            maxFadeError,
            Math.abs(
              midway[component]! -
                (full[component]! + GROUND_HEIGHT[component]!) / 2,
            ),
          );
      }
    expect(checked).toBeGreaterThan(20);
    expect(maxFadeError).toBeLessThanOrEqual(3);
    await sendEvent(tab, "finish-fade");
    await waitForStatus(tab, "faded");
    expect(await tab.locator("body").getAttribute("data-fading")).toBe("false");

    await sendEvent(tab, "lose-device");
    await waitForStatus(tab, "recovered");
    const recovered = await readFrame(tab);
    await matchesReference(recovered.raw, recovered.png);

    await sendEvent(tab, "rise");
    await waitForStatus(tab, "risen");
    const risen = await readFrame(tab);
    expect(
      total(risen.raw, symbolAnchor("behind", cameraAt(6000)), 30, isRed),
    ).toBeGreaterThan(20);
  } finally {
    await tab.close();
  }
});

const showLabels = async (page: Page, text: string) => {
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("text", { detail }));
  }, text);
  await waitForStatus(page, "text " + text);
  return (await readFrame(page)).raw;
};

const differing = (a: RawPixels, b: RawPixels) =>
  Math.round(compare(a, b).farShare * viewportWidth * viewportHeight);

it("loads visible glyphs first and signals a full atlas", async () => {
  const reference = await openViewer("?glyphAtlas=4096");
  let latin: RawPixels;
  let cyrillic: RawPixels;
  try {
    await waitForStatus(reference, "shown");
    latin = await showLabels(reference, "ABO");
    cyrillic = await showLabels(reference, "\u0411\u0416\u041e");
  } finally {
    await reference.close();
  }

  const tab = await openViewer("?glyphAtlas=64");
  try {
    // The initial text leaves little room in a 64-texel atlas.
    await waitForStatus(tab, "shown");
    expect(differing(await showLabels(tab, "ABO"), latin)).toBe(0);
    expect(differing(latin, cyrillic)).toBeGreaterThan(200);
    expect(
      differing(await showLabels(tab, "\u0411\u0416\u041e"), cyrillic),
    ).toBe(0);
    expect(
      Number(await tab.locator("body").getAttribute("data-glyph-atlas-size")),
    ).toBeLessThanOrEqual(64);

    await tab.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("text", { detail: "ABO\u0411\u0416\u041eaj" }),
      );
    });
    await tab.locator("body[data-error]").waitFor({ state: "attached" });
    expect(await tab.locator("body").getAttribute("data-error")).toMatch(
      /[1-9][0-9]* visible glyphs exceed atlas capacity/,
    );
  } finally {
    await tab.close();
  }
});

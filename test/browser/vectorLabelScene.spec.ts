import { elevationTile } from "./surfaceTiles";
import { waitForStatus } from "./pageEvents";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { geodeticFromDegrees } from "../../src/core/ellipsoid";
import { projectToCssPx, type SceneCamera } from "../../src/core/sceneCamera";
import { createSceneFrame, geodeticToScene } from "../../src/core/sceneFrame";
import {
  canvasFixture,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";
import {
  NORTH_HAVERBROOK,
  SEA_LINE,
  SPRINGFIELD,
  TILE,
  VIEWPORT,
  crestHeight,
  VIEWS,
  origin,
  ridgeHeight,
  type ViewName,
} from "./vectorLabelFixture";

const [viewportWidth, viewportHeight] = VIEWPORT;
const dumpDirectory = process.env.TILED_VTKJS_VECTOR_PIXEL_DUMP;

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "vector-label-scene",
    entry: "test/browser/vectorLabelScenePage.ts",
    html: {
      "index.html": canvasFixture(viewportWidth, viewportHeight, true),
    },
    at: "/",
    mounts: { "/vector": resolve("test/fixtures/vector") },
    files: {
      [`/tiles/${TILE.z}/${TILE.x}/${TILE.y}.mvt`]: resolve(
        "test/fixtures/vector/omt-z14.mvt",
      ),
    },
  });
}, 180_000);

afterAll(() => servedPage?.close());

type ElevationRoute = (
  pixelZ: number,
  y: number,
) => Promise<(latitude: number) => number> | ((latitude: number) => number);

const openViewer = async (dem: ElevationRoute = () => ridgeHeight) => {
  const page = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  await page.route("**/dem/**", async (intercept) => {
    const [z, , y] = new URL(intercept.request().url()).pathname
      .replace(/\.png$/, "")
      .split("/")
      .slice(-3)
      .map(Number);
    await intercept.fulfill({
      body: await elevationTile(z!, y!, await dem(z!, y!)),
      contentType: "image/png",
    });
  });
  await page.goto(servedPage!.url("index.html"));
  return page;
};

const show = async (tab: Page, sceneView: ViewName) => {
  await tab.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("view", { detail }));
  }, sceneView);
  await waitForStatus(tab, sceneView);
};

let captureIndex = 0;
const readFrame = async (tab: Page) => {
  const encodedImage = await tab.locator("canvas").screenshot();
  if (dumpDirectory) {
    await mkdir(dumpDirectory, { recursive: true });
    await writeFile(
      resolve(dumpDirectory, `label-scene-${captureIndex++}.png`),
      encodedImage,
    );
  }
  return sharp(encodedImage).removeAlpha().raw().toBuffer();
};

type RawPixels = Buffer;
type PixelRgb = readonly [number, number, number];
const pixel = (
  rawData: RawPixels,
  pixelX: number,
  pixelY: number,
): PixelRgb => {
  const itemIndex = 3 * (pixelY * viewportWidth + pixelX);
  return [
    rawData[itemIndex]!,
    rawData[itemIndex + 1]!,
    rawData[itemIndex + 2]!,
  ];
};

const frameState = createSceneFrame(
  geodeticFromDegrees(origin.lon, origin.lat, 0),
);
const projectLabel = (
  position: { u: number; v: number },
  viewCamera: SceneCamera,
  heightAt: (latitude: number) => number = ridgeHeight,
) => {
  const tilesPerAxis = 2 ** TILE.z;
  const mercator =
    Math.PI * (1 - (2 * (TILE.y + position.v / 4096)) / tilesPerAxis);
  const latitude = (Math.atan(Math.sinh(mercator)) * 180) / Math.PI;
  const longitude = ((TILE.x + position.u / 4096) / tilesPerAxis) * 360 - 180;
  const viewer = geodeticToScene(
    frameState,
    geodeticFromDegrees(longitude, latitude, heightAt(latitude)),
  );
  const [x, y] = projectToCssPx(viewCamera, viewer)!;
  return { x, y };
};

const countInkNear = (
  rawData: RawPixels,
  midpoint: { x: number; y: number },
  halfStroke: number,
  halfHeight: number,
  test: (color: PixelRgb) => boolean,
) => {
  const match: { x: number; y: number }[] = [];
  for (let deltaY = -halfHeight; deltaY <= halfHeight; deltaY++)
    for (let deltaX = -halfStroke; deltaX <= halfStroke; deltaX++) {
      const x = Math.round(midpoint.x + deltaX);
      const y = Math.round(midpoint.y + deltaY);
      if (x < 0 || y < 0 || x >= viewportWidth || y >= viewportHeight) continue;
      if (test(pixel(rawData, x, y))) match.push({ x, y });
    }
  return match;
};

const isRed = ([r, g, b]: PixelRgb) => r > 170 && g < 80 && b < 80;
const isBlue = ([r, g, b]: PixelRgb) => b > 170 && r < 80 && g < 80;
const isGreen = ([r, g, b]: PixelRgb) => g > 120 && r < 80 && b < 80;
const isDark = ([r, g, b]: PixelRgb) => r < 70 && g < 70 && b < 70;
const isWhite = ([r, g, b]: PixelRgb) => r > 250 && g > 250 && b > 250;

const heavierLeft = (ink: readonly { x: number; y: number }[]) => {
  const xCoordinates = ink.map(({ x }) => x);
  const left = Math.min(...xCoordinates);
  const right = Math.max(...xCoordinates);
  const third = (right - left) / 3;
  const firstItem = ink.filter(({ x }) => x <= left + third).length;
  const lastItem = ink.filter(({ x }) => x >= right - third).length;
  return firstItem / lastItem;
};

it("recovers label orientation, priority and occlusion", async () => {
  const tab = await openViewer();
  try {
    await waitForStatus(tab, "nadir");
    const nadir = await readFrame(tab);
    const city = projectLabel(SPRINGFIELD, VIEWS.nadir);
    expect(countInkNear(nadir, city, 40, 16, isRed).length).toBeGreaterThan(40);
    expect(countInkNear(nadir, city, 44, 20, isWhite).length).toBeGreaterThan(
      40,
    );
    expect(countInkNear(nadir, city, 60, 30, isBlue)).toHaveLength(0);
    const haverbrook = projectLabel(NORTH_HAVERBROOK, VIEWS.nadir);
    expect(
      countInkNear(nadir, haverbrook, 40, 16, isGreen).length,
    ).toBeGreaterThan(40);
    const sea = projectLabel(SEA_LINE[1], VIEWS.nadir);
    const seaInk = countInkNear(nadir, sea, 70, 30, isDark);
    expect(seaInk.length).toBeGreaterThan(40);
    expect(heavierLeft(seaInk)).toBeGreaterThan(1.2);
    const summary = JSON.parse(
      (await tab.locator("body").getAttribute("data-stats"))!,
    );
    expect(summary.placements).toBeGreaterThan(0);

    expect(
      await tab.evaluate(() =>
        (
          window as unknown as {
            pendingCallbacks: () => { frames: number; timers: number };
          }
        ).pendingCallbacks(),
      ),
    ).toEqual({ frames: 0, timers: 0 });

    await show(tab, "turned");
    const turned = await readFrame(tab);
    const turnedSea = countInkNear(
      turned,
      projectLabel(SEA_LINE[1], VIEWS.turned),
      70,
      30,
      isDark,
    );
    expect(turnedSea.length).toBeGreaterThan(40);
    expect(heavierLeft(turnedSea)).toBeGreaterThan(1.2);

    await show(tab, "behindRidge");
    const hidden = await readFrame(tab);
    expect(
      countInkNear(
        hidden,
        projectLabel(NORTH_HAVERBROOK, VIEWS.behindRidge),
        40,
        20,
        isGreen,
      ),
    ).toHaveLength(0);
    await show(tab, "beforeRidge");
    const visibleFrame = await readFrame(tab);
    expect(
      countInkNear(
        visibleFrame,
        projectLabel(NORTH_HAVERBROOK, VIEWS.beforeRidge),
        40,
        20,
        isGreen,
      ).length,
    ).toBeGreaterThan(40);

    await show(tab, "nadir");
    const initial = await readFrame(tab);
    await tab.evaluate(() => window.dispatchEvent(new Event("lose-device")));
    await waitForStatus(tab, "recovered");
    const updated = await readFrame(tab);
    let pixelDifference = 0;
    for (let itemIndex = 0; itemIndex < initial.length; itemIndex += 3)
      for (let component = 0; component < 3; component++)
        if (
          Math.abs(
            initial[itemIndex + component]! - updated[itemIndex + component]!,
          ) > 8
        ) {
          pixelDifference++;
          break;
        }
    expect(pixelDifference / (viewportWidth * viewportHeight)).toBeLessThan(
      0.001,
    );
  } finally {
    await tab.close();
  }
});

const centroid = (rawData: RawPixels, test: (color: PixelRgb) => boolean) => {
  let total = 0;
  let totalX = 0;
  let totalY = 0;
  for (let y = 0; y < viewportHeight; y++)
    for (let x = 0; x < viewportWidth; x++)
      if (test(pixel(rawData, x, y))) {
        total++;
        totalX += x;
        totalY += y;
      }
  return { count: total, x: totalX / total, y: totalY / total };
};

it("moves labels as elevation loads under a stationary camera", async () => {
  // Load detailed terrain only after labels appear.
  const ELEVATED = 600;
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const tab = await openViewer(async (z) => {
    if (z < 13) return () => 0;
    await released;
    return () => ELEVATED;
  });
  try {
    await tab.waitForFunction(() => {
      const { labelStats, labelFading } = window as unknown as {
        labelStats?: () => { placements: number; settled: boolean };
        labelFading?: () => boolean;
      };
      const summary = labelStats?.();
      return (
        summary && summary.placements > 0 && summary.settled && !labelFading!()
      );
    });
    const flat = centroid(await readFrame(tab), isRed);
    const city = SPRINGFIELD;
    const onFlat = projectLabel(city, VIEWS.nadir, () => 0);
    const onRaised = projectLabel(city, VIEWS.nadir, () => ELEVATED);
    expect(
      Math.hypot(onRaised.x - onFlat.x, onRaised.y - onFlat.y),
    ).toBeGreaterThan(40);
    expect(flat.count).toBeGreaterThan(40);
    expect(Math.hypot(flat.x - onFlat.x, flat.y - onFlat.y)).toBeLessThan(10);

    release();
    await waitForStatus(tab, "nadir");
    const raised = centroid(await readFrame(tab), isRed);
    expect(raised.count).toBeGreaterThan(40);
    expect(
      Math.hypot(raised.x - onRaised.x, raised.y - onRaised.y),
    ).toBeLessThan(10);
  } finally {
    await tab.close();
  }
});

it("shows elevated labels even with all cell corners offscreen", async () => {
  const tab = await openViewer(() => crestHeight);
  try {
    await waitForStatus(tab, "nadir");
    await show(tab, "crest");
    for (const u of [2048, 2560])
      for (const v of [1024, 1536])
        expect(projectLabel({ u, v }, VIEWS.crest, () => 0).y).toBeGreaterThan(
          2 * viewportHeight,
        );
    const city = centroid(await readFrame(tab), isRed);
    expect(city.count).toBeGreaterThan(40);
    expect(Math.abs(city.x - viewportWidth / 2)).toBeLessThan(20);
  } finally {
    await tab.close();
  }
});

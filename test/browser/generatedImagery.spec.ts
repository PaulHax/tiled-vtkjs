import { waitForStatus, sendEvent } from "./pageEvents";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer } from "./server";

const viewportWidth = 320;
const viewportHeight = 240;
const imageryColor = [250, 10, 10] as const;

let folder = "";
let httpServer: Awaited<ReturnType<typeof startStaticServer>>;

beforeAll(async () => {
  folder = await mkdtemp(resolve(tmpdir(), "generated-imagery-"));
  await build({
    base: "./",
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: folder,
      lib: {
        entry: resolve("test/browser/generatedImageryPage.ts"),
        fileName: "fixture",
        formats: ["es"],
      },
    },
  });
  await writeFile(
    resolve(folder, "index.html"),
    `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:${viewportWidth}px;height:${viewportHeight}px}</style>
<main><canvas></canvas></main>
<script type="module" src="fixture.js"></script>`,
  );
  httpServer = await startStaticServer({ "/fixture": folder });
});

afterAll(async () => {
  await closeBrowsers();
  await httpServer?.close();
  await rm(folder, { recursive: true, force: true });
});

const openViewer = async (mode: string) => {
  const chromiumInstance = await browserFor("software");
  const tab = await chromiumInstance.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  const encodedImage = await sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: {
        r: imageryColor[0],
        g: imageryColor[1],
        b: imageryColor[2],
      },
    },
  })
    .png()
    .toBuffer();
  await tab.route("**/raster/**", (intercept) =>
    intercept.fulfill({ body: encodedImage, contentType: "image/png" }),
  );
  await tab.goto(`${httpServer.origin}/fixture/index.html?mode=${mode}`);
  return tab;
};

const pixelData = async (tab: Page) => {
  const encodedImage = await tab.locator("canvas").screenshot();
  const rawData = await sharp(encodedImage).removeAlpha().raw().toBuffer();
  return (pixelX: number, pixelY: number) => {
    const itemIndex = 3 * (pixelY * viewportWidth + pixelX);
    return [
      rawData[itemIndex]!,
      rawData[itemIndex + 1]!,
      rawData[itemIndex + 2]!,
    ] as const;
  };
};

const decode = ([r, g, second]: readonly [number, number, number]) => {
  const pixelZ = Math.round((r - 20) / 20);
  const pixelX = Math.round((g - 40) / 60);
  const pixelY = Math.round((second - 40) / 60);
  const exact =
    Math.abs(r - (20 + 20 * pixelZ)) <= 2 &&
    Math.abs(g - (40 + 60 * pixelX)) <= 2 &&
    Math.abs(second - (40 + 60 * pixelY)) <= 2 &&
    pixelX >= 0 &&
    pixelX < 4 &&
    pixelY >= 0 &&
    pixelY < 4;
  return exact ? { z: pixelZ, x: pixelX, y: pixelY } : undefined;
};

const cornerLevel = async (tab: Page) => {
  const at = await pixelData(tab);
  const cx = viewportWidth / 2;
  const cy = viewportHeight / 2;
  const regions = [
    { dx: -1, dy: -1 },
    { dx: 1, dy: -1 },
    { dx: -1, dy: 1 },
    { dx: 1, dy: 1 },
  ].map(({ dx: deltaX, dy: deltaY }) => ({
    dx: deltaX,
    dy: deltaY,
    tile: decode(at(cx + deltaX * 8, cy + deltaY * 8)),
  }));
  const level = regions[0]!.tile?.z;
  expect(level).toBeGreaterThan(0);
  const halfSize = 2 ** (level! - 1);
  expect(regions.map(({ tile: mapTile }) => mapTile)).toEqual(
    regions.map(({ dx: deltaX, dy: deltaY }) => ({
      z: level,
      x: (halfSize - (deltaX < 0 ? 1 : 0)) % 4,
      y: (halfSize - (deltaY < 0 ? 1 : 0)) % 4,
    })),
  );
  return level!;
};

it("keeps parent imagery until children arrive and recovers it on device replacement", async () => {
  const tab = await openViewer("generated");
  try {
    await waitForStatus(tab, "wide");
    const wide = await cornerLevel(tab);

    await sendEvent(tab, "hold-and-zoom");
    await waitForStatus(tab, "held");
    expect(await cornerLevel(tab)).toBe(wide);

    await sendEvent(tab, "release");
    await waitForStatus(tab, "close");
    const close = await cornerLevel(tab);
    expect(close).toBeGreaterThan(wide);

    await sendEvent(tab, "lose-device");
    await waitForStatus(tab, "recovered");
    expect(await tab.locator("body").getAttribute("data-painters")).toBe("2");
    expect(await cornerLevel(tab)).toBe(close);
  } finally {
    await tab.close();
  }
});

it("draws generated layers over raster tiles", async () => {
  const page = await openViewer("mixed");
  try {
    await waitForStatus(page, "mixed");
    const at = await pixelData(page);
    expect(at(viewportWidth / 2 - 40, viewportHeight / 2)).toEqual(
      imageryColor,
    );
    expect(
      decode(at(viewportWidth / 2 + 40, viewportHeight / 2)),
    ).toBeDefined();
  } finally {
    await page.close();
  }
});

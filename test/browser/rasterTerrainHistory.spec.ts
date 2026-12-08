import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchHeadlessGpu } from "../reference-viewers/headless-gpu.mjs";
import { startStaticServer, type StaticServer } from "./server";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";

let browser: Browser;
let server: StaticServer;
let closeGpu: (() => Promise<void>) | undefined;
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), "raster-terrain-history-"));
  await build({
    configFile: false,
    base: "./",
    logLevel: "silent",
    build: {
      outDir: directory,
      lib: {
        entry: resolve("test/browser/rasterTerrainHistoryPage.ts"),
        fileName: "fixture",
        formats: ["es"],
      },
    },
  });
  await writeFile(
    resolve(directory, "index.html"),
    `<!doctype html>
<style>html,body,#view{margin:0;width:128px;height:128px}</style>
<div id="view"></div><script type="module" src="fixture.js"></script>`,
  );
  server = await startStaticServer({ "/fixture": directory });
  if (process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1") {
    const launched = await launchHeadlessGpu(chromium);
    browser = launched.browser;
    closeGpu = launched.close;
    return;
  }
  browser = await chromium.launch({
    headless: true,
    args: [
      "--enable-unsafe-webgpu",
      "--enable-features=Vulkan",
      "--use-vulkan=swiftshader",
      "--use-webgpu-adapter=swiftshader",
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
    ],
  });
});

afterAll(async () => {
  if (closeGpu) await closeGpu();
  else await browser?.close();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("clears the opened margins when the calibrated viewport changes within one paint", async () => {
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  try {
    const { read } = await captureWebGpuFramePixels(page, [
      { x: 8, y: 8 },
      { x: 64, y: 64 },
    ]);
    await page.goto(`${server.origin}/fixture/index.html?viewportMargins`);
    await page
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    const error = await page.locator("body").getAttribute("data-error");
    if (error) throw new Error(error);
    const [before, after] = (await read()).slice(-2);
    expect(before?.pixels).toEqual([
      [0, 0, 255],
      [0, 0, 255],
    ]);
    expect(after?.pixels).toEqual([
      [0, 0, 0],
      [255, 0, 0],
    ]);
  } finally {
    await page.close();
  }
});

const tile = (size: number, [r, g, b]: readonly [number, number, number]) =>
  sharp({
    create: { width: size, height: size, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();

it("draws the same settled pixels and elevation after different camera and input histories", async () => {
  const detail = [35, 155, 220] as const;
  const [coarseDem, fineDem, overview, detailed] = await Promise.all([
    tile(32, [128, 0, 0]),
    tile(32, [120, 248, 0]),
    tile(128, [210, 50, 25]),
    tile(128, detail),
  ]);
  const view = async (history: string) => {
    const page = await browser.newPage({
      viewport: { width: 128, height: 128 },
    });
    const zoom = (url: string) => Number(new URL(url).pathname.split("/")[2]);
    try {
      await page.route("**/terrain/**", (route) =>
        route.fulfill({
          body: zoom(route.request().url()) === 14 ? fineDem : coarseDem,
          contentType: "image/png",
        }),
      );
      await page.route("**/seed/**", (route) =>
        route.fulfill({ body: overview, contentType: "image/png" }),
      );
      await page.route("**/imagery/**", (route) =>
        route.fulfill({
          body: zoom(route.request().url()) === 14 ? detailed : overview,
          contentType: "image/png",
        }),
      );
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${server.origin}/fixture/index.html?history=${history}`);
      await page
        .locator("body:is([data-result],[data-error])")
        .waitFor({ state: "attached" })
        .catch((error: Error) => {
          throw new Error(errors.join("\n") || error.message);
        });
      return await page.evaluate(() => {
        if (document.body.dataset.error)
          throw new Error(document.body.dataset.error);
        return JSON.parse(document.body.dataset.result!);
      });
    } finally {
      await page.close();
    }
  };

  const direct = await view("direct");
  expect(direct).toEqual({ elevation: -1800, color: detail });
  for (const history of ["zoom", "pan", "gesture", "zoom-pan"])
    expect(await view(history)).toEqual(direct);
});

it("cross-fades a replaced imagery tile without uncovering the surface", async () => {
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  try {
    await page.goto(`${server.origin}/fixture/index.html?fade`);
    await page
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    const result = await page.evaluate(() => {
      if (document.body.dataset.error)
        throw new Error(document.body.dataset.error);
      return JSON.parse(document.body.dataset.result!);
    });
    expect(result).toEqual({
      before: [240, 0, 0],
      start: [240, 0, 0],
      middle: [120, 0, 120],
      end: [0, 0, 240],
    });
  } finally {
    await page.close();
  }
});

it("draws the retained surface on its first paint after looking at the sky", async () => {
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  try {
    await page.goto(server.origin + "/fixture/index.html?sky");
    await page
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    const result = await page.evaluate(() => {
      if (document.body.dataset.error)
        throw new Error(document.body.dataset.error);
      return JSON.parse(document.body.dataset.result!);
    });
    expect(result.before).toEqual([240, 0, 0]);
    expect(result.sky).not.toEqual(result.before);
    expect(result.resumed).toEqual(result.before);
  } finally {
    await page.close();
  }
});

it("joins the shared edge of sloped DEMs when the adjacent tile arrives later", async () => {
  let release!: () => void;
  const east = new Promise<void>((resolve) => {
    release = resolve;
  });
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  const terrain = async (heights: readonly number[]) => {
    const pixels = Buffer.from(
      Array.from({ length: 64 }, (_, i) => {
        const height = 32768 + heights[i % 8]!;
        return [height >> 8, height & 255, 0];
      }).flat(),
    );
    return sharp(pixels, { raw: { width: 8, height: 8, channels: 3 } })
      .png()
      .toBuffer();
  };
  const [coarse, west, adjacent] = await Promise.all([
    terrain(Array.from({ length: 8 }, () => 0)),
    terrain([-70, -50, -30, -10, 10, 30, 50, 70]),
    terrain([90, 110, 130, 150, 170, 190, 210, 230]),
  ]);
  try {
    await page.exposeFunction("releaseEastTerrain", release);
    await page.route("**/join-dem/**", async (route) => {
      const key = new URL(route.request().url()).pathname;
      if (key.endsWith("/14/2886/7120.png")) await east;
      const body = key.endsWith("/14/2885/7120.png")
        ? west
        : key.endsWith("/14/2886/7120.png")
          ? adjacent
          : coarse;
      await route.fulfill({ body, contentType: "image/png" });
    });
    await page.goto(server.origin + "/fixture/index.html?join");
    const result = page.locator("body:is([data-result],[data-error])");
    await result.waitFor({ state: "attached" });
    expect(await result.getAttribute("data-error")).toBeNull();
    const { westBefore, westAfter, eastAfter } = JSON.parse(
      (await result.getAttribute("data-result"))!,
    );
    expect(westBefore).toBeCloseTo(70, 0);
    expect(westAfter).toBeCloseTo(80, 0);
    expect(eastAfter).toBeCloseTo(80, 0);
  } finally {
    release();
    await page.close();
  }
});

it("keeps navigation above resident terrain when the ground is outside the frustum", async () => {
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  const [coarse, hill] = await Promise.all([
    tile(8, [128, 0, 0]),
    tile(8, [128, 192, 0]),
  ]);
  try {
    await page.route("**/clearance-dem/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({
        body: path.includes("/14/") ? hill : coarse,
        contentType: "image/png",
      });
    });
    await page.goto(server.origin + "/fixture/index.html?clearance");
    const result = page.locator("body:is([data-result],[data-error])");
    await result.waitFor({ state: "attached" });
    expect(await result.getAttribute("data-error")).toBeNull();
    const { sky, height } = JSON.parse(
      (await result.getAttribute("data-result"))!,
    );
    expect(sky).toBe(true);
    expect(height).toBeGreaterThan(192);
  } finally {
    await page.close();
  }
});

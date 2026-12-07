import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { expect, it } from "vitest";

import { launchHeadlessGpu } from "../reference-viewers/headless-gpu.mjs";
import { startStaticServer } from "./server";

it("renders imagery into the supplied canvas and exposes visible attributions", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "streaming-scene-"));
  try {
    await build({
      base: "./",
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: directory,
        lib: {
          entry: resolve("test/browser/streamingScenePage.mjs"),
          fileName: "fixture",
          formats: ["es"],
        },
      },
    });
    await writeFile(
      resolve(directory, "index.html"),
      `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:128px;height:128px}</style>
<main><canvas></canvas></main><output></output><button>Hide imagery</button>
<script type="module" src="fixture.js"></script>`,
    );
    const server = await startStaticServer({ "/fixture": directory });
    let closeGpu: (() => Promise<void>) | undefined;
    let browser: Browser | undefined;
    try {
      const hardware = process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1";
      const gpu = hardware ? await launchHeadlessGpu(chromium) : undefined;
      closeGpu = gpu?.close;
      const launched: Browser =
        gpu?.browser ??
        (await chromium.launch({
          headless: true,
          args: [
            "--enable-unsafe-webgpu",
            "--enable-features=Vulkan",
            "--use-vulkan=swiftshader",
            "--use-webgpu-adapter=swiftshader",
            "--enable-unsafe-swiftshader",
            "--use-angle=swiftshader",
          ],
        }));
      browser = launched;
      const page = await launched.newPage({
        viewport: { width: 128, height: 156 },
      });
      const tile = await sharp({
        create: {
          width: 1,
          height: 1,
          channels: 3,
          background: { r: 32, g: 220, b: 96 },
        },
      })
        .png()
        .toBuffer();
      await page.route("**/imagery/**", (route) =>
        route.fulfill({
          body: tile,
          contentType: "image/png",
        }),
      );
      await page.goto(`${server.origin}/fixture/index.html`);
      await page
        .locator("body:is([data-ready],[data-error])")
        .waitFor({ state: "attached" });
      expect(await page.locator("body").getAttribute("data-error")).toBeNull();
      expect(await page.locator("body").getAttribute("data-ready")).toBe(
        "true",
      );
      await page.getByText("Fixture imagery", { exact: true }).waitFor();
      const screenshot = await page.locator("canvas").screenshot();
      const color = await sharp(screenshot)
        .extract({ left: 63, top: 63, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      expect([...color]).toEqual([32, 220, 96]);
      await page.getByRole("button", { name: "Hide imagery" }).click();
      await page
        .getByText("Fixture imagery", { exact: true })
        .waitFor({ state: "hidden" });
    } finally {
      if (closeGpu) await closeGpu();
      else await browser?.close();
      await server.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

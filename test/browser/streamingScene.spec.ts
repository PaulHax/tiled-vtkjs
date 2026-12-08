import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { expect, it } from "vitest";

import { terrainCoverageFixture } from "../fixtures/tilesetJson";
import { launchHeadlessGpu } from "../reference-viewers/headless-gpu.mjs";
import { startStaticServer } from "./server";

it.each(["plain", "region", "projection", "coverage"])(
  "renders the scene and applies the %s fixture",
  async (fixture) => {
    const region = fixture === "region";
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
<main><canvas></canvas></main><output></output><button>Hide imagery</button><button data-west>Look west</button>
<button data-project>Project</button><button data-update>Update</button><button data-release>Release</button>
<script type="module" src="fixture.js"></script>`,
      );
      const server = await startStaticServer({
        "/fixture": directory,
        "/library": resolve("dist"),
      });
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
        const elevation = await sharp({
          create: {
            width: 1,
            height: 1,
            channels: 4,
            background: { r: 128, g: 100, b: 0, alpha: 1 },
          },
        })
          .png()
          .toBuffer();
        const outside: string[] = [];
        await page.route("**/terrain/**", (route) => {
          const segments = new URL(route.request().url()).pathname.split("/");
          const z = Number(segments[2]);
          const x = Number(segments[3]);
          if (z > 0 && x < 2 ** (z - 1)) outside.push(segments.join("/"));
          return route.fulfill({ body: elevation, contentType: "image/png" });
        });
        if (fixture === "coverage") {
          const tiles = terrainCoverageFixture();
          await page.route("**/replacement/**", (route) => {
            const key = new URL(route.request().url()).pathname
              .split("/")
              .at(-1)!;
            const tile = tiles.get(key);
            if (!tile) return route.fulfill({ status: 404 });
            return route.fulfill({
              body: tile.body,
              contentType:
                tile.kind === "json" ? "application/json" : "model/gltf-binary",
            });
          });
        }
        await page.goto(
          `${server.origin}/fixture/index.html${fixture === "plain" ? "" : "?" + fixture + "=1"}`,
        );
        await page
          .locator("body:is([data-ready],[data-error])")
          .waitFor({ state: "attached" });
        expect(
          await page.locator("body").getAttribute("data-error"),
        ).toBeNull();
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
        if (fixture === "coverage") {
          for (const [name, stage, left, covered] of [
            ["Project", "plain", 34, [32, 220, 96]],
            ["Update", "covered", 34, [255, 0, 0]],
            ["Look west", "panned", 15, [255, 0, 0]],
            ["Release", "removed", 15, [32, 220, 96]],
          ] as const) {
            await page.getByRole("button", { name, exact: true }).click();
            await page
              .locator("body[data-replacement='" + stage + "']")
              .waitFor({ state: "attached" });
            const image = await page.locator("canvas").screenshot();
            const pixel = (x: number) =>
              sharp(image)
                .extract({ left: x, top: 64, width: 1, height: 1 })
                .removeAlpha()
                .raw()
                .toBuffer();
            expect([...(await pixel(left))]).toEqual(covered);
            expect([...(await pixel(95))]).toEqual([32, 220, 96]);
          }
        }
        if (fixture === "projection") {
          for (const [index, name, expected] of [
            [1, "Project", [239, 47, 50]],
            [2, "Update", [13, 77, 229]],
            [3, "Release", [32, 220, 96]],
          ] as const) {
            await page.getByRole("button", { name, exact: true }).click();
            await page
              .locator("body[data-projection='" + index + "']")
              .waitFor({ state: "attached" });
            const image = await page.locator("canvas").screenshot();
            const center = await sharp(image)
              .extract({ left: 63, top: 63, width: 1, height: 1 })
              .removeAlpha()
              .raw()
              .toBuffer();
            expect([...center]).toEqual(expected);
          }
        }
        if (region) {
          await page.getByRole("button", { name: "Look west" }).click();
          await page
            .locator("body[data-west='true']")
            .waitFor({ state: "attached" });
          expect(outside).toEqual([]);
        }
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
  },
);

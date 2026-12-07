import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import sharp from "sharp";
import { build } from "vite";
import { expect, it } from "vitest";
import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer } from "./server";

const width = 320;
const height = 240;

it("idles at a low angle when finer imagery covers both raster fallbacks", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "surface-raster-idle-"));
  try {
    await build({
      base: "./",
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: directory,
        lib: {
          entry: resolve("test/browser/surfaceRasterIdlePage.ts"),
          fileName: "fixture",
          formats: ["es"],
        },
      },
    });
    await writeFile(
      resolve(directory, "index.html"),
      `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}#view{width:${width}px;height:${height}px}</style>
<div id="view"></div><button disabled>Load fallback imagery</button>
<output id="status"></output><output id="presentations"></output>
<script type="module" src="fixture.js"></script>`,
    );
    const server = await startStaticServer({ "/fixture": directory });
    try {
      const browser = await browserFor("software");
      const page = await browser.newPage({
        viewport: { width, height: height + 40 },
        deviceScaleFactor: 1,
      });
      try {
        const waitForCheckpoint = async (attribute: string) => {
          await page
            .locator(`body:is([${attribute}],[data-error])`)
            .waitFor({ state: "attached" });
          expect(
            await page.locator("body").getAttribute("data-error"),
          ).toBeNull();
        };
        const checkPixels = async () => {
          const image = await page.locator("canvas").screenshot();
          const { data } = await sharp(image)
            .removeAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
          const at = (y: number) => {
            const offset = (y * width + width / 2) * 3;
            return Array.from(data.subarray(offset, offset + 3));
          };
          expect(at(height / 4)).toEqual([255, 0, 255]);
          expect(at((height * 3) / 4)).toEqual([27, 90, 222]);
        };

        await page.goto(server.origin + "/fixture/index.html");
        await waitForCheckpoint("data-fine-ready");
        await checkPixels();

        await page
          .getByRole("button", { name: "Load fallback imagery" })
          .click();
        await waitForCheckpoint("data-fallback-check");
        expect.soft(await page.locator("#status").textContent()).toBe("Idle");
        expect
          .soft(await page.locator("#presentations").textContent())
          .toBe("0");
        await checkPixels();
      } finally {
        await page.close();
      }
    } finally {
      try {
        await closeBrowsers();
      } finally {
        await server.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

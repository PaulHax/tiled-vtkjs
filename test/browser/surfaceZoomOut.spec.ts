import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import sharp from "sharp";
import { build } from "vite";
import { expect, it } from "vitest";

import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer } from "./server";

const width = 480;
const height = 300;

const gate = () => {
  let open!: () => void;
  const reached = new Promise<void>((done) => {
    open = done;
  });
  return { reached, open };
};

const tile = (red: number, green: number, blue: number) =>
  sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: { r: red, g: green, b: blue },
    },
  })
    .png()
    .toBuffer();

it("keeps the ground covered when wider imagery waits behind a small patch budget", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "surface-zoom-out-"));
  try {
    await build({
      base: "./",
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: directory,
        lib: {
          entry: resolve("test/browser/surfaceZoomOutPage.ts"),
          fileName: "fixture",
          formats: ["es"],
        },
      },
    });
    await writeFile(
      resolve(directory, "index.html"),
      `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:${width}px;height:${height}px}</style>
<main><canvas></canvas></main><button>Zoom out</button>
<script type="module" src="fixture.js"></script>`,
    );
    const server = await startStaticServer({ "/fixture": directory });
    try {
      const browser = await browserFor("software");
      const page = await browser.newPage({
        viewport: { width, height: height + 40 },
        deviceScaleFactor: 1,
      });
      const [seed, green, blue] = await Promise.all([
        tile(128, 128, 128),
        tile(24, 190, 67),
        tile(27, 90, 222),
      ]);
      const arrivals = gate();
      const responses = gate();
      let hold = false;
      const body = page.locator("body");
      const painted = async (status: string) => {
        await page
          .locator(`body:is([data-status="${status}"],[data-error])`)
          .waitFor({ state: "attached" });
        expect(await body.getAttribute("data-error")).toBeNull();
      };
      const lowerGround = async () => {
        const png = await page.locator("canvas").screenshot();
        const raw = await sharp(png)
          .extract({ left: 32, top: 236, width: width - 64, height: 44 })
          .removeAlpha()
          .raw()
          .toBuffer();
        let background = 0;
        let green = 0;
        let blue = 0;
        for (let i = 0; i < raw.length; i += 3) {
          const r = raw[i]!;
          const g = raw[i + 1]!;
          const b = raw[i + 2]!;
          background += Number(r > 240 && g < 16 && b > 240);
          green += Number(r === 24 && g === 190 && b === 67);
          blue += Number(r === 27 && g === 90 && b === 222);
        }
        return { background, green, blue };
      };
      const signal = (event: string) =>
        page.evaluate((name) => {
          window.dispatchEvent(new Event(name));
        }, event);
      try {
        await page.route("**/seed/**", (route) =>
          route.fulfill({ body: seed, contentType: "image/png" }),
        );
        await page.route("**/imagery/**", async (route) => {
          const delaying = hold;
          if (delaying) {
            arrivals.open();
            await responses.reached;
          }
          await route.fulfill({
            body: delaying ? blue : green,
            contentType: "image/png",
          });
        });
        await page.goto(server.origin + "/fixture/index.html");
        await painted("seed");
        expect((await lowerGround()).background).toBe(0);
        await signal("visit-close-camera");
        await painted("close");
        expect((await lowerGround()).green).toBeGreaterThan(0);

        hold = true;
        await page.getByRole("button", { name: "Zoom out" }).click();
        await arrivals.reached;
        await signal("imagery-held");
        await painted("wide");
        const during = await lowerGround();
        const stats = JSON.parse((await body.getAttribute("data-stats"))!);

        responses.open();
        await signal("imagery-released");
        await painted("released");
        const after = await lowerGround();

        expect.soft(during.background).toBe(0);
        expect.soft(stats.selected).toBe(stats.presented);
        expect.soft(stats.dropped).toBe(0);
        expect(after.background).toBe(0);
        expect(after.blue).toBeGreaterThan(0);
      } finally {
        responses.open();
        await page.close();
      }
    } finally {
      await closeBrowsers();
      await server.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

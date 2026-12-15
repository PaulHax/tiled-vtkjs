import { sendEvent, waitForStatus } from "./pageEvents";
import sharp from "sharp";
import { expect, it } from "vitest";

import { openFixturePage } from "./fixturePage";

const width = 480;
const height = 300;

const gate = () => {
  const { promise: reached, resolve: open } = Promise.withResolvers<void>();
  return { reached, open };
};

const mapTile = (red: number, green: number, blue: number) =>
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
  const sample = await openFixturePage({
    name: "surface-zoom-out",
    entry: "test/browser/surfaceZoomOutPage.ts",
    html: {
      "index.html": `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:${width}px;height:${height}px}</style>
<main><canvas></canvas></main><button>Zoom out</button>
<script type="module" src="fixture.js"></script>`,
    },
  });
  try {
    const { browser: chromiumInstance, server: httpServer } = sample;
    const tab = await chromiumInstance.newPage({
      viewport: { width, height: height + 40 },
      deviceScaleFactor: 1,
    });
    const [randomSeed, green, blue] = await Promise.all([
      mapTile(128, 128, 128),
      mapTile(24, 190, 67),
      mapTile(27, 90, 222),
    ]);
    const arrivedTiles = gate();
    const replies = gate();
    let hold = false;
    const responseBody = tab.locator("body");
    const sampleGround = async () => {
      const encodedImage = await tab.locator("canvas").screenshot();
      const rawData = await sharp(encodedImage)
        .extract({ left: 32, top: 236, width: width - 64, height: 44 })
        .removeAlpha()
        .raw()
        .toBuffer();
      let backdrop = 0;
      let green = 0;
      let blue = 0;
      for (let index = 0; index < rawData.length; index += 3) {
        const r = rawData[index]!;
        const g = rawData[index + 1]!;
        const b = rawData[index + 2]!;
        backdrop += Number(r > 240 && g < 16 && b > 240);
        green += Number(r === 24 && g === 190 && b === 67);
        blue += Number(r === 27 && g === 90 && b === 222);
      }
      return { background: backdrop, green, blue };
    };
    try {
      await tab.route("**/seed/**", (intercept) =>
        intercept.fulfill({ body: randomSeed, contentType: "image/png" }),
      );
      await tab.route("**/imagery/**", async (intercept) => {
        const blocked = hold;
        if (blocked) {
          arrivedTiles.open();
          await replies.reached;
        }
        await intercept.fulfill({
          body: blocked ? blue : green,
          contentType: "image/png",
        });
      });
      await tab.goto(httpServer.origin + "/fixture/index.html");
      await waitForStatus(tab, "seed");
      expect((await sampleGround()).background).toBe(0);
      await sendEvent(tab, "visit-close-camera");
      await waitForStatus(tab, "close");
      expect((await sampleGround()).green).toBeGreaterThan(0);

      hold = true;
      await tab.getByRole("button", { name: "Zoom out" }).click();
      await arrivedTiles.reached;
      await sendEvent(tab, "imagery-held");
      await waitForStatus(tab, "wide");
      const during = await sampleGround();
      const summary = JSON.parse(
        (await responseBody.getAttribute("data-stats"))!,
      );

      replies.open();
      await sendEvent(tab, "imagery-released");
      await waitForStatus(tab, "released");
      const after = await sampleGround();

      expect.soft(during.background).toBe(0);
      expect.soft(summary.selected).toBe(summary.presented);
      expect.soft(summary.dropped).toBe(0);
      expect(after.background).toBe(0);
      expect(after.blue).toBeGreaterThan(0);
    } finally {
      replies.open();
      await tab.close();
    }
  } finally {
    await sample.close();
  }
});

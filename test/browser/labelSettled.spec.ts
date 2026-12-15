import { resolve } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { openFixturePage, type FixturePage } from "./fixturePage";

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "label-settled",
    entry: "test/browser/labelSettledPage.ts",
    html: {
      "index.html":
        '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0}canvas{display:block;width:128px;height:128px}</style><canvas></canvas><script type="module" src="./fixture.js"></script>',
    },
    at: "/",
    mounts: { "/glyphs": resolve("test/fixtures/vector/glyphs") },
    files: {
      "/tiles/14/2621/6331.mvt": resolve("test/fixtures/vector/omt-z14.mvt"),
    },
  });
}, 180_000);

afterAll(() => servedPage?.close());

type Stats = { placements: number; symbols: number; settled: boolean };

it("delays settlement until missing glyphs arrive", async () => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 128, height: 128 },
    deviceScaleFactor: 1,
  });
  const reportedErrors: string[] = [];
  tab.on("pageerror", (cause) => reportedErrors.push(cause.message));
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await tab.route("**/glyphs/**", async (intercept) => {
    await held;
    await intercept.continue();
  });
  try {
    await tab.goto(servedPage!.url("index.html"));
    await tab
      .locator("html:is([data-ready],[data-error])")
      .waitFor({ state: "attached" });
    expect(await tab.locator("html").getAttribute("data-error")).toBeNull();

    // Only the glyph response remains pending.
    await tab.waitForFunction(
      () =>
        (window as unknown as { labelStats: () => Stats }).labelStats()
          .placements > 0 &&
        !(window as unknown as { loopRunning: () => boolean }).loopRunning(),
    );
    const held_ = await tab.evaluate(() =>
      (window as unknown as { labelStats: () => Stats }).labelStats(),
    );
    expect(held_.symbols).toBe(0);
    expect(held_.settled).toBe(false);

    release();
    await tab.waitForFunction(() => {
      const w = window as unknown as {
        labelStats: () => Stats;
        labelFading: () => boolean;
        loopRunning: () => boolean;
      };
      return w.labelStats().settled && !w.labelFading() && !w.loopRunning();
    });
    expect(
      await tab.evaluate(
        () =>
          (window as unknown as { labelStats: () => Stats }).labelStats()
            .symbols,
      ),
    ).toBe(1);
    const rawData = await sharp(await tab.locator("canvas").screenshot())
      .removeAlpha()
      .raw()
      .toBuffer();
    let red = 0;
    for (let index = 0; index < rawData.length; index += 3)
      if (
        rawData[index]! > 150 &&
        rawData[index + 1]! < 80 &&
        rawData[index + 2]! < 80
      )
        red++;
    expect(red).toBeGreaterThan(20);
    expect(reportedErrors).toEqual([]);
  } finally {
    release();
    await tab.close();
  }
});

it("requires placement for the current camera before settling", async () => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 128, height: 128 },
    deviceScaleFactor: 1,
  });
  const reportedErrors: string[] = [];
  tab.on("pageerror", (cause) => reportedErrors.push(cause.message));
  try {
    await tab.goto(servedPage!.url("index.html"));
    await tab
      .locator("html:is([data-ready],[data-error])")
      .waitFor({ state: "attached" });
    expect(await tab.locator("html").getAttribute("data-error")).toBeNull();
    const idle = () =>
      tab.waitForFunction(() => {
        const w = window as unknown as {
          labelStats: () => Stats;
          labelFading: () => boolean;
          loopRunning: () => boolean;
        };
        return (
          w.labelStats().placements > 0 &&
          w.labelStats().settled &&
          !w.labelFading() &&
          !w.loopRunning()
        );
      });
    await idle();
    await tab.evaluate(() =>
      (window as unknown as { goSouth: () => void }).goSouth(),
    );
    await idle();
    const observed = await tab.evaluate(() =>
      (
        window as unknown as {
          moveDuringPlacement: () => Promise<{
            placements: number;
            labelPixels: number;
          }>;
        }
      ).moveDuringPlacement(),
    );
    expect(observed.placements).toBeGreaterThanOrEqual(2);
    expect(observed.labelPixels).toBeGreaterThan(20);
    expect(reportedErrors).toEqual([]);
  } finally {
    await tab.close();
  }
});

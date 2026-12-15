import type { Route } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  canvasFixture,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";

const viewportWidth = 320;
const viewportHeight = 200;

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "pre-device-first-frame",
    entry: "test/browser/preDeviceFirstFramePage.ts",
    html: {
      "index.html": canvasFixture(viewportWidth, viewportHeight),
    },
    at: "/",
  });
}, 180_000);

afterAll(() => servedPage?.close());

const mapTile = (r: number, g: number, b: number) =>
  sharp({
    create: { width: 256, height: 256, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();

type WindowWithAdapter = {
  adapterRequests: number;
  releaseAdapter: () => void;
};

it("draws loaded terrain as soon as the device is ready", async () => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  try {
    await tab.addInitScript(() => {
      const graphics = navigator.gpu;
      const pendingRequest = graphics.requestAdapter.bind(graphics);
      const snapshot = window as unknown as WindowWithAdapter;
      const disposed = new Promise<void>((resolve) => {
        snapshot.releaseAdapter = resolve;
      });
      snapshot.adapterRequests = 0;
      graphics.requestAdapter = async (config) => {
        snapshot.adapterRequests += 1;
        await disposed;
        return pendingRequest(config);
      };
    });
    const [ground, imageryLayer] = await Promise.all([
      mapTile(128, 0, 0),
      mapTile(24, 190, 67),
    ]);
    const serve = (responseBody: Buffer) => (intercept: Route) =>
      intercept.fulfill({ body: responseBody, contentType: "image/png" });
    await tab.route("**/terrain/**", serve(ground));
    await tab.route("**/imagery/**", serve(imageryLayer));
    await tab.goto(servedPage!.url("index.html"));

    const responseBody = tab.locator("body");
    await tab
      .locator("body:is([data-decoded],[data-error])")
      .waitFor({ state: "attached" });
    expect(await responseBody.getAttribute("data-error")).toBeNull();
    expect(await responseBody.getAttribute("data-decoded")).toBe("true");
    expect(
      await tab.evaluate(
        () => (window as unknown as WindowWithAdapter).adapterRequests,
      ),
    ).toBe(1);

    await tab.evaluate(() =>
      (window as unknown as WindowWithAdapter).releaseAdapter(),
    );
    await tab
      .locator("body:is([data-background],[data-error])")
      .waitFor({ state: "attached" });
    expect(await responseBody.getAttribute("data-error")).toBeNull();
    expect(
      Number(await responseBody.getAttribute("data-drawn")),
    ).toBeGreaterThan(0);
    expect(await responseBody.getAttribute("data-background")).toBe("0");
  } finally {
    await tab.close();
  }
});

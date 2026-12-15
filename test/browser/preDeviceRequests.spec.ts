import type { Page, Route } from "playwright";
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
    name: "pre-device-requests",
    entry: "test/browser/preDeviceRequestsPage.ts",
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
  holdAdapter: () => void;
  ticksAcross: (renderedFrames: number) => Promise<number>;
};

const deferAdapter = (page: Page) =>
  page.addInitScript(() => {
    const graphics = navigator.gpu;
    const pendingRequest = graphics.requestAdapter.bind(graphics);
    const snapshot = window as unknown as WindowWithAdapter;
    let disposed = Promise.resolve();
    snapshot.holdAdapter = () => {
      disposed = new Promise<void>((resolve) => {
        snapshot.releaseAdapter = resolve;
      });
    };
    snapshot.adapterRequests = 0;
    snapshot.holdAdapter();
    graphics.requestAdapter = async (config) => {
      snapshot.adapterRequests += 1;
      await disposed;
      return pendingRequest(config);
    };
  });

const countTicks = (page: Page, frames: number) =>
  page.evaluate(
    (total) => (window as unknown as WindowWithAdapter).ticksAcross(total),
    frames,
  );

const loadMap = async (page: Page) => {
  const serve = async (layer: string, body: Buffer) => {
    const started = Promise.withResolvers<void>();
    await page.route(`**/${layer}/**`, (route: Route) => {
      started.resolve();
      return route.fulfill({ body, contentType: "image/png" });
    });
    return started;
  };
  const [ground, imagery] = await Promise.all([
    mapTile(128, 0, 0),
    mapTile(24, 190, 67),
  ]);
  const terrainRequest = await serve("terrain", ground);
  const imageryRequest = await serve("imagery", imagery);
  await page.goto(servedPage!.url("index.html"));
  await Promise.all([terrainRequest.promise, imageryRequest.promise]);
};
const settledPixels = async (page: Page) => {
  const body = page.locator("body");
  await page
    .locator("body:is([data-settled],[data-error])")
    .waitFor({ state: "attached" });
  expect(await body.getAttribute("data-error")).toBeNull();
  return sharp(await page.locator("canvas").screenshot())
    .removeAlpha()
    .raw()
    .toBuffer();
};

const openPage = () =>
  servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });

it("requests tiles while adapter selection is pending", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    await loadMap(tab);
    expect(
      await tab.evaluate(
        () =>
          (window as unknown as { adapterRequests: number }).adapterRequests,
      ),
    ).toBe(1);
    expect(await tab.locator("body[data-device]").count()).toBe(0);

    await tab.evaluate(() =>
      (window as unknown as { releaseAdapter: () => void }).releaseAdapter(),
    );
    const rawData = await settledPixels(tab);
    let backdrop = 0;
    for (let index = 0; index < rawData.length; index += 3)
      if (
        rawData[index]! > 240 &&
        rawData[index + 1]! < 16 &&
        rawData[index + 2]! > 240
      )
        backdrop += 1;
    expect(backdrop).toBe(0);
  } finally {
    await tab.close();
  }
});

it("downloads tiles without GPU or frame callbacks", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    await tab.addInitScript(() => {
      const snapshot = window as unknown as { releaseFrames: () => void };
      const pendingRequest = window.requestAnimationFrame.bind(window);
      const blocked: FrameRequestCallback[] = [];
      window.requestAnimationFrame = (onComplete) => {
        blocked.push(onComplete);
        return blocked.length;
      };
      snapshot.releaseFrames = () => {
        window.requestAnimationFrame = pendingRequest;
        for (const onComplete of blocked.splice(0)) pendingRequest(onComplete);
      };
    });
    await loadMap(tab);
    expect(await tab.locator("body[data-device]").count()).toBe(0);

    await tab.evaluate(() => {
      const snapshot = window as unknown as {
        releaseAdapter: () => void;
        releaseFrames: () => void;
      };
      snapshot.releaseAdapter();
      snapshot.releaseFrames();
    });
    const rawData = await settledPixels(tab);
    let backdrop = 0;
    for (let index = 0; index < rawData.length; index += 3)
      if (
        rawData[index]! > 240 &&
        rawData[index + 1]! < 16 &&
        rawData[index + 2]! > 240
      )
        backdrop += 1;
    expect(backdrop).toBe(0);
  } finally {
    await tab.close();
  }
});

it("launches decoder workers ahead of the first response", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    const blocked: Route[] = [];
    await tab.route("**/terrain/**", (intercept) => {
      blocked.push(intercept);
    });
    await tab.route("**/imagery/**", (intercept) => {
      blocked.push(intercept);
    });
    const worker = tab.waitForEvent("worker", (option) =>
      /surfacePreparation/.test(option.url()),
    );
    await tab.goto(servedPage!.url("index.html"));
    await worker;
    expect(
      tab.workers().filter((each) => /surfacePreparation/.test(each.url())),
    ).toHaveLength(1);
  } finally {
    await tab.close();
  }
});

it("sleeps until the adapter or network responds", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    const blocked: Route[] = [];
    const { promise: firstRequest, resolve: requested } =
      Promise.withResolvers<void>();
    const hold = (intercept: Route) => {
      blocked.push(intercept);
      requested();
    };
    await tab.route("**/terrain/**", hold);
    await tab.route("**/imagery/**", hold);
    await tab.goto(servedPage!.url("index.html"));
    await firstRequest;
    expect(await countTicks(tab, 10)).toBe(0);
  } finally {
    await tab.close();
  }
});

it("suspends rendering while replacing the device", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    const [ground, imageryLayer] = await Promise.all([
      mapTile(128, 0, 0),
      mapTile(24, 190, 67),
    ]);
    const serve = (responseBody: Buffer) => (intercept: Route) =>
      intercept.fulfill({ body: responseBody, contentType: "image/png" });
    await tab.route("**/terrain/**", serve(ground));
    await tab.route("**/imagery/**", serve(imageryLayer));
    await tab.goto(servedPage!.url("index.html"));
    await tab.evaluate(() =>
      (window as unknown as WindowWithAdapter).releaseAdapter(),
    );
    const responseBody = tab.locator("body");
    const stableFrame = async () => {
      await tab
        .locator("body:is([data-settled],[data-error])")
        .waitFor({ state: "attached" });
      expect(await responseBody.getAttribute("data-error")).toBeNull();
    };
    await stableFrame();

    await tab.evaluate(() => {
      const snapshot = window as unknown as WindowWithAdapter & {
        requestDeviceReset: () => void;
      };
      snapshot.holdAdapter();
      delete document.body.dataset.settled;
      snapshot.requestDeviceReset();
    });
    await tab.waitForFunction(
      () => (window as unknown as WindowWithAdapter).adapterRequests === 2,
    );
    expect(await countTicks(tab, 10)).toBe(0);

    await tab.evaluate(() =>
      (window as unknown as WindowWithAdapter).releaseAdapter(),
    );
    await stableFrame();
  } finally {
    await tab.close();
  }
});

it("runs drag selection at most once per startup frame", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    await tab.goto(servedPage!.url("index.html?content=none"));
    await tab.mouse.move(viewportWidth / 2, viewportHeight / 2);
    await tab.mouse.down();
    // Dragging keeps the frame loop alive.
    expect(await countTicks(tab, 10)).toBeLessThanOrEqual(11);
    expect(await tab.locator("body[data-device]").count()).toBe(0);
    await tab.mouse.up();
  } finally {
    await tab.close();
  }
});

it("rejects readiness when disposed before initialization", async () => {
  const tab = await openPage();
  try {
    await deferAdapter(tab);
    await tab.goto(servedPage!.url("index.html?content=none"));
    await tab.waitForFunction(
      () => (window as unknown as WindowWithAdapter).adapterRequests === 1,
    );
    const outcome = await tab.evaluate(() => {
      const snapshot = window as unknown as WindowWithAdapter & {
        disposeScene: () => void;
        readyOutcome: () => Promise<string>;
      };
      const stableFrame = snapshot.readyOutcome();
      snapshot.disposeScene();
      snapshot.releaseAdapter();
      return stableFrame;
    });
    expect(outcome).toBe("AbortError");
  } finally {
    await tab.close();
  }
});

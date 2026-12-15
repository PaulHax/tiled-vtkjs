import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

import { openFixturePage, type FixturePage } from "./fixturePage";
import type { StaticServer } from "./server";

let server: StaticServer;
let chromiumInstance: Browser;
let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "point-view",
    entry: "test/browser/pointViewPage.ts",
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
    },
  });
  ({ browser: chromiumInstance, server } = servedPage);
});

afterAll(() => servedPage?.close());

const evaluateView = async (
  throttled: boolean,
  residency?: number | "memory-cut",
) => {
  const page = await chromiumInstance.newPage({
    viewport: { width: 128, height: 256 },
  });
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(error.message));
  try {
    if (throttled) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    const url = new URL("/fixture/index.html", server.origin);
    if (throttled) url.searchParams.set("held", "1");
    if (residency === "memory-cut") url.searchParams.set(residency, "");
    else if (residency !== undefined)
      url.searchParams.set("residency", String(residency));
    await page.goto(url.href);
    const output = page.locator('output[data-ready="true"]');
    await output.waitFor().catch((cause) => {
      throw new Error(failures.join("\n") || "Point fixture did not paint", {
        cause,
      });
    });
    const body = (await output.textContent())!;
    expect(body).toMatch(/^\{/);
    return JSON.parse(body);
  } finally {
    await page.close();
  }
};

it("refines a point cloud across camera, device pixel ratio, projection and visibility changes", async () => {
  const result = await evaluateView(false);
  const overview = { color: [255, 0, 0], pick: "hit" };
  const detail = { color: [0, 255, 0], pick: "hit" };
  const background = { color: [0, 0, 0], pick: "miss" };
  expect(result.overview.root).toMatchObject(overview);
  expect(result.overview.detail.color).toEqual(background.color);
  expect(result.overview.detail.distancePx ?? Infinity).toBeGreaterThan(4);
  expect(result.near.detail).toMatchObject(detail);
  expect(result.pixelRatio.width).toBeGreaterThan(result.near.width);
  expect(result.pixelRatio.detail).toMatchObject(detail);
  expect(result.orthographic.detail).toMatchObject(detail);
  expect(result.hidden.detail).toEqual(background);
  expect(result.restored.detail).toMatchObject(detail);
  expect(result.recreated.detail).toMatchObject(detail);
  expect(result.panPick).toBe("hit");
});

it("requests and displays the same point detail with a held gesture and throttled CPU", async () => {
  const baseline = await evaluateView(false);
  const throttled = await evaluateView(true);
  expect(baseline.near.loaded).toEqual(["detail", "overview"]);
  expect(throttled.near).toEqual(baseline.near);
});

it("evicts inactive point payloads under the cache cap and renders them again when shown", async () => {
  const result = await evaluateView(false, 0);
  expect(result.before).toEqual([255, 0, 0]);
  expect(result.other).toEqual([0, 255, 0]);
  expect(result.restored).toEqual([255, 0, 0]);
  expect(result.redLoads).toBe(2);
  expect(result.cache).toBeLessThanOrEqual(150 * 1024);
});

it("keeps one visible point draw independent of the number of warmed hidden members", async () => {
  const small = await evaluateView(false, 2);
  const large = await evaluateView(false, 8);
  expect(small.warmed).toBe(2);
  expect(large.warmed).toBe(8);
  expect(small.pixel).toEqual([255, 0, 0]);
  expect(large.pixel).toEqual(small.pixel);
  expect(small.draws).toBeGreaterThan(0);
  expect(large.draws).toBe(small.draws);
  expect(large.props).toBe(small.props);
});

it("keeps the additive ancestors and reports a memory-limited cut from either camera history", async () => {
  const result = await evaluateView(false, "memory-cut");
  expect(result.farCut.pixels).toEqual([
    [255, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]);
  for (const cut of [result.fromFar, result.fromMiddle]) {
    expect(cut.pixels).toEqual([
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 0],
    ]);
    expect(cut.tiles).toEqual(["0-0-0-0", "1-1-0-0"]);
    expect(cut.count).toBe(2);
    expect(cut.cacheBytes).toBeLessThanOrEqual(150 * 1024);
    expect(cut.memoryLimited).toBe(true);
    expect(cut.pointBudget).toBeLessThan(50_000);
  }
});

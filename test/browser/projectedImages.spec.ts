import { resolve } from "node:path";

import type { Browser, Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { openFixturePage, type FixturePage } from "./fixturePage";
import type { StaticServer } from "./server";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";

let httpServer: StaticServer;
let browser: Browser;
let imagery: Buffer;
let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "projected-images",
    entry: "test/browser/projectedImagesPage.ts",
    html: {
      "index.html": `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:128px;height:128px}</style>
<main><canvas></canvas></main><output data-frame hidden></output><output role="alert"></output>
<script type="module" src="fixture.js"></script>`,
    },
    mounts: { "/library": resolve("dist") },
  });
  ({ browser, server: httpServer } = servedPage);
  imagery = await sharp({
    create: {
      width: 1,
      height: 1,
      channels: 3,
      background: { r: 32, g: 220, b: 96 },
    },
  })
    .png()
    .toBuffer();
}, 60_000);

afterAll(() => servedPage?.close());

type RGB = readonly [number, number, number];
type Paint = { slots: RGB[]; halves: RGB[]; notice: string };
const green: RGB = [32, 220, 96];
const red: RGB = [239, 47, 50];
const blue: RGB = [13, 77, 229];
const yellow: RGB = [242, 190, 41];
const purple: RGB = [177, 60, 200];
const cyan: RGB = [37, 194, 207];

const expectPixels = (actual: readonly RGB[], expected: readonly RGB[]) => {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((rgb, index) => {
    const difference = rgb.map((channel, i) =>
      Math.abs(channel - actual[index]![i]!),
    );
    expect
      .soft(Math.max(...difference), `sample ${index}: ${actual[index]}`)
      .toBeLessThanOrEqual(2);
  });
};

const paint = async (
  page: Page,
  stage: string,
  button?: string,
): Promise<Paint> => {
  if (button)
    await page.getByRole("button", { name: button, exact: true }).click();
  const frame = page.locator(
    `[data-frame]:is([data-stage="${stage}"],[data-stage="failed"])`,
  );
  await frame.waitFor({ state: "attached" });
  const notice = (await page.getByRole("alert").textContent()) ?? "";
  expect(await frame.getAttribute("data-stage"), notice).toBe(stage);
  return { ...JSON.parse((await frame.textContent())!), notice };
};

const execute = async (
  variant: string,
  check: (tab: Page) => Promise<void>,
  prepare?: (tab: Page) => Promise<void>,
) => {
  const page = await browser.newPage({ viewport: { width: 128, height: 320 } });
  try {
    await prepare?.(page);
    await page.route("**/imagery/**", (route) =>
      route.fulfill({ body: imagery, contentType: "image/png" }),
    );
    await page.goto(httpServer.origin + "/fixture/index.html?mode=" + variant);
    await paint(page, "ready");
    await check(page);
  } finally {
    await page.close();
  }
};

it("moves a projected image without rereading the original canvas", () =>
  execute("pose", async (page) => {
    const first = await paint(page, "initial", "Project source");
    expectPixels(first.slots, [green, red, green, green, green]);
    const moved = await paint(page, "moved", "Move projection");
    expectPixels(moved.slots, [green, green, green, red, green]);
    expect(moved.notice).toBe("");
  }));

it("keeps terrain visible while compiling projected imagery", () => {
  let renderedFrames!: Awaited<ReturnType<typeof captureWebGpuFramePixels>>;
  return execute(
    "pose&compile=async",
    async (tab) => {
      const initial = (await renderedFrames.read()).length;
      const firstItem = await paint(tab, "initial", "Project source");
      expectPixels(firstItem.slots, [green, red, green, green, green]);
      const updated = (await renderedFrames.read()).slice(initial);
      expect(updated.length).toBeGreaterThan(0);
      for (const { pixels: pixelData } of updated)
        expectPixels(pixelData as readonly RGB[], [green, green]);
    },
    async (tab) => {
      renderedFrames = await captureWebGpuFramePixels(tab, [
        { x: 64, y: 102 },
        { x: 114, y: 64 },
      ]);
    },
  );
});

it("enforces four active projected images while retaining hidden handles", () =>
  execute("limit", async (page) => {
    const original = [red, blue, yellow, purple, green];
    const replacement = [red, blue, yellow, green, cyan];
    const full = await paint(page, "full", "Project four");
    expectPixels(full.slots, original);

    const refusedAdd = await paint(page, "add-refused", "Try fifth while full");
    expect.soft(refusedAdd.notice).not.toBe("");
    expectPixels(refusedAdd.slots, original);

    const fifth = await paint(
      page,
      "fifth-visible",
      "Hide fourth and project fifth",
    );
    expectPixels(fifth.slots, replacement);
    expect(fifth.notice).toBe("");

    const refusedShow = await paint(
      page,
      "show-refused",
      "Try showing hidden image",
    );
    expect.soft(refusedShow.notice).not.toBe("");
    expectPixels(refusedShow.slots, replacement);

    const restored = await paint(
      page,
      "fourth-restored",
      "Release fifth and show fourth",
    );
    expectPixels(restored.slots, original);
    expect(restored.notice).toBe("");
  }));

it("replaces a projected image when the new source has different dimensions", () =>
  execute("resize", async (page) => {
    const first = await paint(page, "initial", "Project original");
    expectPixels(first.halves, [red, red]);
    const resized = await paint(page, "resized", "Replace with larger source");
    expectPixels(resized.halves, [blue, yellow]);
    expect(resized.notice).toBe("");
  }));

it("paints owned projector pixels after real device destruction and explicit reset", () =>
  execute("loss", async (page) => {
    const first = await paint(page, "initial", "Project original");
    expectPixels(first.halves, [red, red]);
    const resized = await paint(page, "resized", "Replace with larger source");
    expectPixels(resized.halves, [blue, yellow]);
    expect(resized.notice).toBe("");

    const recovered = await paint(
      page,
      "recovered",
      "Destroy device and recover",
    );
    expectPixels(recovered.halves, [blue, yellow]);
    expect(
      await page.locator("[data-frame]").getAttribute("data-loss-reason"),
    ).toBe("destroyed");
    expect(recovered.notice).toBe("");
  }));

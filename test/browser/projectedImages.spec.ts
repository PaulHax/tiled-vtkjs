import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { Browser, Page } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";

let directory = "";
let server: StaticServer | undefined;
let browser: Browser;
let imagery: Buffer;

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), "projected-images-"));
  await build({
    base: "./",
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      lib: {
        entry: resolve("test/browser/projectedImagesPage.mjs"),
        fileName: "fixture",
        formats: ["es"],
      },
    },
  });
  await writeFile(
    resolve(directory, "index.html"),
    `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:128px;height:128px}</style>
<main><canvas></canvas></main><output data-frame hidden></output><output role="alert"></output>
<script type="module" src="fixture.js"></script>`,
  );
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
  server = await startStaticServer({
    "/fixture": directory,
    "/library": resolve("dist"),
  });
  browser = await browserFor("software");
}, 60_000);

afterAll(async () => {
  await closeBrowsers();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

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

const run = async (mode: string, check: (page: Page) => Promise<void>) => {
  const page = await browser.newPage({ viewport: { width: 128, height: 320 } });
  try {
    await page.route("**/imagery/**", (route) =>
      route.fulfill({ body: imagery, contentType: "image/png" }),
    );
    await page.goto(server!.origin + "/fixture/index.html?mode=" + mode);
    await paint(page, "ready");
    await check(page);
  } finally {
    await page.close();
  }
};

it("moves a projected image without rereading the original canvas", () =>
  run("pose", async (page) => {
    const first = await paint(page, "initial", "Project source");
    expectPixels(first.slots, [green, red, green, green, green]);
    const moved = await paint(page, "moved", "Move projection");
    expectPixels(moved.slots, [green, green, green, red, green]);
    expect(moved.notice).toBe("");
  }));

it("enforces four active projected images while retaining hidden handles", () =>
  run("limit", async (page) => {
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
  run("resize", async (page) => {
    const first = await paint(page, "initial", "Project original");
    expectPixels(first.halves, [red, red]);
    const resized = await paint(page, "resized", "Replace with larger source");
    expectPixels(resized.halves, [blue, yellow]);
    expect(resized.notice).toBe("");
  }));

it("paints owned projector pixels after real device destruction and explicit reset", () =>
  run("loss", async (page) => {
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

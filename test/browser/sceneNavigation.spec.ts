import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchHeadlessGpu } from "../reference-viewers/headless-gpu.mjs";
import { startStaticServer } from "./server";

type Point = readonly [x: number, y: number];
type Chart = Record<"center" | "east" | "west" | "north" | "south", Point>;
type Check = (after: Chart, before: Chart) => boolean;

const palette = {
  center: [255, 0, 0],
  east: [0, 255, 0],
  west: [0, 0, 255],
  north: [255, 255, 0],
  south: [255, 0, 255],
} satisfies Record<keyof Chart, readonly [number, number, number]>;

const width = 480;
const height = 360;
const midpoint: Point = [width / 2, height / 2];
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const eastWest = (chart: Chart) => distance(chart.east, chart.west);
const northSouth = (chart: Chart) => distance(chart.north, chart.south);
const angle = ({ east, west }: Chart) =>
  (Math.atan2(east[1] - west[1], east[0] - west[0]) * 180) / Math.PI;
const between = (value: number, low: number, high: number) =>
  value >= low && value <= high;

let browser: Browser;
let directory: string | undefined;
let close: (() => Promise<void>) | undefined;
let closeGpu: (() => Promise<void>) | undefined;
let url: string;

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), "scene-map-gestures-"));
  await build({
    base: "./",
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      lib: {
        entry: resolve("test/browser/sceneNavigationPage.mjs"),
        fileName: "fixture",
        formats: ["es"],
      },
    },
  });
  await writeFile(
    resolve(directory, "index.html"),
    `
<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:${width}px;height:${height}px}</style>
<main><canvas></canvas></main><input aria-label="Other control" value="text">
<script type="module" src="fixture.js"></script>`,
  );
  const server = await startStaticServer({ "/fixture": directory });
  close = server.close;
  url = new URL("fixture/index.html", server.origin).href;
  if (process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1") {
    const gpu = await launchHeadlessGpu(chromium);
    closeGpu = gpu.close;
    browser = gpu.browser;
    const adapterPage = await browser.newPage();
    try {
      await adapterPage.goto(url);
      const adapter = await adapterPage.evaluate(async () => {
        const info = (await navigator.gpu.requestAdapter())?.info;
        return (
          info && {
            vendor: info.vendor,
            architecture: info.architecture,
            fallback: info.isFallbackAdapter,
          }
        );
      });
      expect(adapter?.fallback).toBe(false);
      console.info("Native WebGPU gesture adapter", adapter);
    } finally {
      await adapterPage.close();
    }
  } else {
    browser = await chromium.launch({
      headless: true,
      args: [
        "--enable-unsafe-webgpu",
        "--enable-features=Vulkan",
        "--use-vulkan=swiftshader",
        "--use-webgpu-adapter=swiftshader",
        "--enable-unsafe-swiftshader",
        "--use-angle=swiftshader",
      ],
    });
  }
});

afterAll(async () => {
  await browser?.close();
  await closeGpu?.();
  await close?.();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const paintedChart = async (page: Page): Promise<Chart | undefined> => {
  const screenshot = await page.locator("canvas").screenshot();
  const { data, info } = await sharp(screenshot)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const entries = Object.entries(palette) as [keyof Chart, readonly number[]][];
  const sums = entries.map(() => [0, 0, 0]);
  for (let i = 0; i < data.length; i += 3) {
    const pixel = i / 3;
    for (const [index, [, color]] of entries.entries()) {
      if (!color.every((channel, k) => Math.abs(data[i + k]! - channel) <= 12))
        continue;
      const sum = sums[index]!;
      sum[0]! += pixel % info.width;
      sum[1]! += Math.floor(pixel / info.width);
      sum[2]!++;
      break;
    }
  }
  if (sums.some(([, , count]) => count! < 4)) return;
  const centroids = new Map(
    entries.map(([key], index) => {
      const [x, y, count] = sums[index]!;
      const center: Point = [x! / count!, y! / count!];
      return [key, center];
    }),
  );
  return {
    center: centroids.get("center")!,
    east: centroids.get("east")!,
    west: centroids.get("west")!,
    north: centroids.get("north")!,
    south: centroids.get("south")!,
  };
};

const key = async (page: Page, name: string) => {
  await page.mouse.click(...midpoint);
  await page.keyboard.press(name);
};

const drag = async (
  page: Page,
  start: Point,
  end: Point,
  modifier: string,
  during?: () => Promise<void>,
) => {
  await page.keyboard.down(modifier);
  try {
    await page.mouse.move(...start);
    await page.mouse.down();
    await page.mouse.move(...end, { steps: 10 });
    await during?.();
  } finally {
    await page.mouse.up();
    await page.keyboard.up(modifier);
  }
};

const touch = async (
  page: Page,
  start: readonly Point[],
  end: readonly Point[],
) => {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: start.map(([x, y], id) => ({ x, y, id })),
    });
    for (let step = 1; step <= 12; ++step) {
      await client.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: start.map(([x, y], id) => ({
          x: x + ((end[id]![0] - x) * step) / 12,
          y: y + ((end[id]![1] - y) * step) / 12,
          id,
        })),
      });
    }
    await client.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await client.detach();
  }
};

const sameScaleAndAngle = (a: Chart, b: Chart) =>
  between(eastWest(a) / eastWest(b), 0.93, 1.07) &&
  Math.abs(angle(a) - angle(b)) < 4;

const cases: readonly {
  name: string;
  act: (page: Page, chart: Chart) => Promise<void>;
  check: Check;
}[] = [
  {
    name: "moves east by the keyboard step without changing scale or bearing",
    act: (page) => key(page, "ArrowRight"),
    check: (a, b) =>
      between(b.center[0] - a.center[0], 94, 106) &&
      Math.abs(a.center[1] - b.center[1]) < 3 &&
      sameScaleAndAngle(a, b),
  },
  {
    name: "doubles the scale around the view center with the plus key",
    act: (page) => key(page, "+"),
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 1.9, 2.1) &&
      distance(a.center, b.center) < 3,
  },
  {
    name: "zooms two levels with shifted plus",
    act: (page) => key(page, "Shift+Equal"),
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 3.82, 4.1) &&
      distance(a.center, b.center) < 3,
  },
  {
    name: "turns around the view center with a shifted arrow",
    act: (page) => key(page, "Shift+ArrowRight"),
    check: (a, b) =>
      between(angle(b) - angle(a), 13, 17) &&
      distance(a.center, b.center) < 3 &&
      between(eastWest(a) / eastWest(b), 0.95, 1.05),
  },
  {
    name: "halves the scale around the view center with the minus key",
    act: (page) => key(page, "-"),
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 0.47, 0.53) &&
      distance(a.center, b.center) < 3,
  },
  {
    name: "zooms about an off-center landmark on double-click",
    act: (page, chart) => page.mouse.dblclick(...chart.east),
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 1.9, 2.1) &&
      distance(a.east, b.east) < 3 &&
      b.center[0] - a.center[0] > 35,
  },
  {
    name: "preserves ordinary left drag pan without turning or zooming",
    act: async (page) => {
      await page.mouse.move(...midpoint);
      await page.mouse.down();
      await page.mouse.move(295, 180);
    },
    check: (a, b) =>
      between(a.center[0] - b.center[0], 51, 59) &&
      Math.abs(a.center[1] - b.center[1]) < 3 &&
      sameScaleAndAngle(a, b),
  },
  {
    name: "preserves right drag orbit around the map center",
    act: async (page) => {
      await page.mouse.move(...midpoint);
      await page.mouse.down({ button: "right" });
      await page.mouse.move(295, 180);
    },
    check: (a, b) =>
      between(angle(b) - angle(a), 37, 46) &&
      distance(a.center, b.center) < 4 &&
      between(eastWest(a) / eastWest(b), 0.94, 1.06),
  },
  {
    name: "keeps the cursor anchor when scrolling the wheel",
    act: async (page, chart) => {
      await page.mouse.move(...chart.east);
      await page.mouse.wheel(0, -100);
    },
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 1.17, 1.27) &&
      distance(a.east, b.east) < 3,
  },
  {
    name: "centers and fits the drawn shift-drag rectangle",
    act: (page) =>
      drag(page, [130, 100], [286, 240], "Shift", async () => {
        const screenshot = await page.screenshot();
        const outline = await sharp(screenshot)
          .extract({ left: 130, top: 120, width: 1, height: 1 })
          .removeAlpha()
          .raw()
          .toBuffer();
        expect([...outline]).toEqual([68, 136, 238]);
      }),
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 2.3, 2.8) &&
      between(a.center[0] - b.center[0], 75, 90) &&
      between(a.center[1] - b.center[1], 20, 32) &&
      Math.abs(angle(a) - angle(b)) < 4,
  },
  {
    name: "changes bearing around the map center on control-left drag",
    act: (page) => drag(page, midpoint, [290, 180], "Control"),
    check: (a, b) =>
      between(angle(b) - angle(a), 32, 48) &&
      distance(a.center, b.center) < 4 &&
      between(eastWest(a) / eastWest(b), 0.94, 1.06),
  },
  {
    name: "increases scale around the two-contact midpoint on pinch",
    act: (page) =>
      touch(
        page,
        [
          [180, 180],
          [300, 180],
        ],
        [
          [140, 180],
          [340, 180],
        ],
      ),
    check: (a, b) =>
      between(eastWest(a) / eastWest(b), 1.5, 1.75) &&
      distance(a.center, b.center) < 4 &&
      Math.abs(angle(a) - angle(b)) < 4,
  },
  {
    name: "turns around the two-contact midpoint on twist",
    act: (page) =>
      touch(
        page,
        [
          [160, 180],
          [320, 180],
        ],
        [
          [195, 114],
          [285, 246],
        ],
      ),
    check: (a, b) =>
      between(angle(a) - angle(b), 35, 65) &&
      distance(a.center, b.center) < 5 &&
      between(eastWest(a) / eastWest(b), 0.9, 1.1),
  },
  {
    name: "pitches around the map center when both contacts move up",
    act: (page) =>
      touch(
        page,
        [
          [170, 210],
          [310, 210],
        ],
        [
          [170, 132],
          [310, 132],
        ],
      ),
    check: (a, b) =>
      between(northSouth(a) / northSouth(b), 0.7, 0.88) &&
      distance(a.center, b.center) < 5 &&
      Math.abs(angle(a) - angle(b)) < 4 &&
      between(eastWest(a) / eastWest(b), 0.94, 1.06),
  },
];

it.each(cases)("$name", async ({ act, check }) => {
  const page = await browser.newPage({
    viewport: { width, height: height + 35 },
    hasTouch: true,
  });
  try {
    await page.goto(url);
    let before: Chart | undefined;
    await expect
      .poll(async () => {
        before = await paintedChart(page);
        return before !== undefined;
      })
      .toBe(true);
    await act(page, before!);
    let after: Chart | undefined;
    try {
      await expect
        .poll(async () => {
          after = await paintedChart(page);
          return after !== undefined && check(after, before!);
        })
        .toBe(true);
    } catch (error) {
      throw new Error(
        `Painted chart before ${JSON.stringify(before)}; after ${JSON.stringify(after)}`,
        {
          cause: error,
        },
      );
    }
  } finally {
    await page.close();
  }
});

it("leaves arrow keys in a focused text input", async () => {
  const page = await browser.newPage({
    viewport: { width, height: height + 35 },
  });
  try {
    await page.goto(url);
    const input = page.getByRole("textbox", { name: "Other control" });
    await input.press("End");
    await input.press("ArrowLeft");
    await input.press("X");
    await expect.poll(() => input.inputValue()).toBe("texXt");
  } finally {
    await page.close();
  }
});

import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

import { resolve } from "node:path";

import { checkerGlb } from "../fixtures/checkerGlb";
import { gaussianGlb } from "../fixtures/gaussianGlb";
import { openFixturePage, type FixturePage } from "./fixturePage";

const SIDE_LENGTH = 128;

let chromiumInstance: Browser;
let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "view-options",
    entry: "test/browser/viewOptionsPage.ts",
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
    },
    mounts: { "/decoder": resolve("dist") },
  });
  ({ browser: chromiumInstance } = servedPage);
});

afterAll(() => servedPage?.close());

const splatModel = gaussianGlb({
  mutate(_json, components) {
    components.get("POSITION")!.set([0, 0.3, 0, 0, -0.3, 0, 0, 0, 0.9]);
    components.get("KHR_gaussian_splatting:SCALE")!.fill(0.25);
    components.get("KHR_gaussian_splatting:OPACITY")!.set([0.7, 0.7, 0]);
    components
      .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
      .set(
        [230, 20, 20, 20, 20, 230, 0, 0, 0].map(
          (sample) => (sample / 255 - 0.5) / 0.2820947917738781,
        ),
      );
  },
});

const harmonicsModel = gaussianGlb({
  degree: 1,
  mutate(_json, components) {
    components.get("POSITION")!.set([0, 0, 0, 50, 0, 0, 60, 0, 0]);
    components.get("KHR_gaussian_splatting:SCALE")!.fill(0.5);
    components.get("KHR_gaussian_splatting:OPACITY")!.set([1, 0, 0]);
    components.get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!.fill(0);
    for (let coefficient = 0; coefficient < 3; coefficient += 1)
      components
        .get("KHR_gaussian_splatting:SH_DEGREE_1_COEF_" + coefficient)!
        .set(
          coefficient === 2
            ? [0.9, 0, -0.9, 0, 0, 0, 0, 0, 0]
            : new Float32Array(9),
        );
  },
});

type FrameSequence = Record<string, number[]>;

const captureFrames = async (
  query: string,
  status = "ready",
): Promise<FrameSequence> => {
  const tab = await chromiumInstance.newPage({
    viewport: { width: SIDE_LENGTH, height: 200 },
  });
  const issues: string[] = [];
  tab.on("pageerror", (error) => issues.push(error.message));
  const splatBounds = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (const [scene, box, body] of [
    ["texture", [0, -20, 0, 2, 0, 0, 0, 20, 0, 0, 0, 0.1], await checkerGlb()],
    ["splats", splatBounds, Buffer.from(splatModel)],
    ["harmonics", splatBounds, Buffer.from(harmonicsModel)],
  ] as const) {
    await tab.route(`**/${scene}/tileset.json`, (route) =>
      route.fulfill({
        json: {
          asset: { version: "1.1" },
          geometricError: 0,
          root: {
            boundingVolume: { box },
            geometricError: 0,
            refine: "REPLACE",
            content: { uri: "model.glb" },
          },
        },
      }),
    );
    await tab.route(`**/${scene}/model.glb`, (route) =>
      route.fulfill({ body }),
    );
  }
  try {
    await tab.goto(servedPage!.url("index.html?" + query));
    const out = tab.locator('output[data-ready="true"]');
    await out.waitFor().catch((cause) => {
      throw new Error(issues.join("\n") || "View produced no frame", {
        cause,
      });
    });
    expect(await out.textContent()).toBe(status);
    expect(issues).toEqual([]);
    return await tab.evaluate(
      () => (window as unknown as { frames: FrameSequence }).frames,
    );
  } finally {
    await tab.close();
  }
};

const channels = (
  pixelData: readonly number[],
  pixelX: number,
  pixelY: number,
) => {
  const itemIndex = 4 * (pixelY * SIDE_LENGTH + pixelX);
  return pixelData.slice(itemIndex, itemIndex + 3);
};

it("matches the synchronous render once compilation finishes", async () => {
  const sync = await captureFrames("compile=sync");
  const async = await captureFrames("compile=async", "ready, skipped draws");
  const midpoint = SIDE_LENGTH / 2;
  for (const renderedFrames of [sync, async]) {
    expect(channels(renderedFrames.settled!, midpoint - 20, midpoint)).toEqual([
      160, 160, 160,
    ]);
    expect(channels(renderedFrames.settled!, midpoint + 20, midpoint)).toEqual([
      160, 160, 160,
    ]);
    expect(channels(renderedFrames.settled!, 2, 2)).toEqual([0, 0, 0]);
  }
  expect(async.settled).toEqual(sync.settled);
});

const measureRowContrast = (
  pixels: readonly number[],
  rows: readonly number[],
) => {
  let total = 0;
  for (const y of rows) {
    let lower = 255;
    let upper = 0;
    for (let x = SIDE_LENGTH / 4; x < (3 * SIDE_LENGTH) / 4; x += 1) {
      const [r, green, second] = channels(pixels, x, y);
      const luminance = (r! + green! + second!) / 3;
      lower = Math.min(lower, luminance);
      upper = Math.max(upper, luminance);
    }
    total += upper - lower;
  }
  return total / rows.length;
};

it("retains checkerboard contrast at a shallow angle", async () => {
  const { settled } = await captureFrames("scene=texture&compile=sync");
  const rowCount: number[] = [];
  for (let y = 0; y < SIDE_LENGTH; y += 1) {
    const [r, , second] = channels(settled!, SIDE_LENGTH / 2, y);
    if (r === second) rowCount.push(y);
  }
  expect(rowCount.length).toBeGreaterThan(32);
  // Far-row contrast averages 36 with trilinear filtering and 47 with 4x anisotropy.
  expect(measureRowContrast(settled!, rowCount.slice(0, 16))).toBeGreaterThan(
    42,
  );
});

it("keeps splats in depth order during and after an orbit", async () => {
  const orbit = await captureFrames("scene=splats&compile=sync");
  const reference = await captureFrames("scene=splats&end&compile=sync");
  const center = SIDE_LENGTH / 2;
  const initial = channels(orbit.settled!, center, center);
  const final = channels(reference.settled!, center, center);
  expect(initial[0]!).toBeGreaterThan(initial[2]! + 40);
  expect(final[2]!).toBeGreaterThan(final[0]! + 20);
  expect(orbit.moving).toEqual(reference.settled);
  expect(orbit.moved).toEqual(reference.settled);
});

it("draws identical pixels after settling", async () => {
  const expectStill = (renderedFrames: FrameSequence, fieldName: string) => {
    expect(renderedFrames[fieldName + "Redrawn"]).toEqual(
      renderedFrames[fieldName],
    );
    expect(renderedFrames[fieldName + "Resettled"]).toEqual(
      renderedFrames[fieldName],
    );
  };
  const still = await captureFrames("scene=splats&redraw&compile=sync");
  const centre = channels(still.settled!, SIDE_LENGTH / 2, SIDE_LENGTH / 2);
  expect(centre[0]!).toBeGreaterThan(centre[2]! + 40);
  expectStill(still, "settled");
  expectStill(still, "moved");
  const turned = channels(still.moved!, SIDE_LENGTH / 2, SIDE_LENGTH / 2);
  expect(turned[2]!).toBeGreaterThan(turned[0]! + 20);

  for (const params of [
    "scene=splats&degree=1&redraw&compile=sync",
    "scene=harmonics&degree=1&redraw&compile=sync",
  ]) {
    const renderedFrames = await captureFrames(params);
    expectStill(renderedFrames, "settled");
    if (renderedFrames.turned) expectStill(renderedFrames, "turned");
  }
  for (const add of ["splats", "harmonics"]) {
    const shared = await captureFrames(
      "scene=splats&add=" + add + "&redraw&compile=sync",
    );
    expectStill(shared, "added");
  }
});

it("shades depth discontinuities only when eye-dome lighting is enabled", async () => {
  const {
    settled: stableFrame,
    shaded,
    unshaded,
    recreated,
  } = await captureFrames("edl&compile=sync");
  expect(unshaded).toEqual(stableFrame);
  for (const [bitmap, radius] of [
    [shaded!, 1],
    [recreated!, 2],
  ] as const) {
    const hasChanges: [number, number][] = [];
    for (let y = 0; y < SIDE_LENGTH; y += 1)
      for (let x = 0; x < SIDE_LENGTH; x += 1)
        if (
          channels(bitmap, x, y).join() !== channels(stableFrame!, x, y).join()
        )
          hasChanges.push([x, y]);
    const columns = [...new Set(hasChanges.map(([x]) => x))].sort(
      (first, second) => first - second,
    );
    expect(columns.length).toBe(radius);
    expect(columns.at(-1)! - columns[0]!).toBe(radius - 1);
    expect(columns[0]!).toBeGreaterThan(SIDE_LENGTH / 2);
    expect(hasChanges.length).toBeGreaterThan(50 * radius);
    for (const [x, y] of hasChanges) {
      const initial = channels(stableFrame!, x, y);
      const updated = channels(bitmap, x, y);
      expect(updated.every((sample, i) => sample < initial[i]!)).toBe(true);
    }
  }
});

it("changes GPU splat colors as the viewpoint moves", async () => {
  const midpoint = (pixelData: readonly number[]) =>
    channels(pixelData, SIDE_LENGTH / 2, SIDE_LENGTH / 2);
  const cpu = await captureFrames("scene=harmonics&compile=sync");
  const graphics = await captureFrames("scene=harmonics&degree=1&compile=sync");
  const red = midpoint(cpu.settled!);
  const blue = midpoint(cpu.turned!);
  expect(red[0]!).toBeGreaterThan(red[2]! + 100);
  expect(blue[2]!).toBeGreaterThan(blue[0]! + 100);
  // Only GPU shading follows a moving camera.
  expect(midpoint(cpu.jumped!)).toEqual(red);
  for (const [observedValue, expectedValue] of [
    [graphics.settled!, red],
    [graphics.jumped!, blue],
    [graphics.turned!, blue],
  ] as const)
    midpoint(observedValue).forEach((sample, component) =>
      expect(Math.abs(sample - expectedValue[component]!)).toBeLessThanOrEqual(
        3,
      ),
    );
  expect(graphics.bytes![0]!).toBeGreaterThan(cpu.bytes![0]!);
  expect(graphics.bytes![1]!).toBeGreaterThan(cpu.bytes![1]!);

  const plain = await captureFrames("scene=splats&end&compile=sync");
  const asked = await captureFrames("scene=splats&end&degree=1&compile=sync");
  expect(asked.settled).toEqual(plain.settled);
  expect(asked.bytes).toEqual(plain.bytes);
});

it("keeps splats visible while harmonic buffers grow", async () => {
  const { settled, centres, added } = await captureFrames(
    "scene=splats&add=harmonics&compile=sync",
  );
  expect(channels(settled!, SIDE_LENGTH / 2, SIDE_LENGTH / 2)).not.toEqual([
    0, 0, 0,
  ]);
  expect(added).not.toEqual(settled);
  const lost: number[][] = [];
  for (let itemIndex = 0; itemIndex < centres!.length; itemIndex += 3) {
    const centre = centres!.slice(itemIndex, itemIndex + 3);
    if (centre.every((sample) => sample === 0)) lost.push(centre);
  }
  expect(centres!.length).toBeGreaterThan(0);
  expect(lost).toEqual([]);
});

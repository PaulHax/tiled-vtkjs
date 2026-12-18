import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  openFixturePage,
  SURFACE_FIXTURE_HTML,
  type FixturePage,
} from "./fixturePage";
import { rampHeight, mercatorX, RAMP_ORIGIN, RAMP_BASE } from "./reliefRamp";
import { terrainTile } from "./surfaceTiles";
import type { NavigationRun } from "./surfaceNavigationPage";

let fixture: FixturePage;
beforeAll(async () => {
  fixture = await openFixturePage({
    name: "surface-navigation",
    entry: "test/browser/surfaceNavigationPage.ts",
    html: { "index.html": SURFACE_FIXTURE_HTML },
  });
});
afterAll(() => fixture?.close());

// Red encodes the source level independently of the checkerboard.
const imageTile = (z: number, x: number, y: number) => {
  const pixels = Buffer.alloc(64 * 64 * 3);
  for (let row = 0; row < 64; row++)
    for (let col = 0; col < 64; col++) {
      const offset = (row * 64 + col) * 3;
      const scale = 2 ** (15 - z);
      const light =
        (Math.floor(((x * 64 + col) * scale) / 16) +
          Math.floor(((y * 64 + row) * scale) / 16)) %
        2;
      pixels[offset] = 16 + 14 * z;
      pixels[offset + 1] = light ? 190 : 80;
      pixels[offset + 2] = light ? 115 : 60;
    }
  return sharp(pixels, { raw: { width: 64, height: 64, channels: 3 } })
    .png()
    .toBuffer();
};
type Scenario =
  | "block"
  | "budget"
  | "globe"
  | "oblique"
  | "regional"
  | "pullback"
  | "limited"
  | "motion"
  | "overview"
  | "wall"
  | "missing";
const run = async (scenario: Scenario) => {
  const out = process.env.SURFACE_CAPTURE;
  const directory = out && join(out, scenario);
  const page = await fixture.browser.newPage({
    viewport: { width: 192, height: 128 },
    deviceScaleFactor: 1,
  });
  const trace: unknown[] = [];
  const requests: string[] = [];
  try {
    if (scenario === "limited")
      await page.addInitScript(() => {
        // Admit only the first four local imagery requests, independent of
        // server response order. World overviews and heights remain available.
        let remaining = 4;
        const fetchTile = window.fetch;
        window.fetch = (input, init) => {
          const match = /\/imagery\/(\d+)\//.exec(String(input));
          if (match && Number(match[1]) > 2 && remaining-- <= 0)
            return Promise.resolve(new Response(null, { status: 404 }));
          return fetchTile(input, init);
        };
      });
    if (directory) {
      await mkdir(directory, { recursive: true });
      await page.exposeFunction(
        "recordFrame",
        async ({ png, ...frame }: { png: string }) => {
          const file = String(trace.length).padStart(4, "0") + ".png";
          trace.push({ ...frame, file, requests: requests.splice(0) });
          await writeFile(
            join(directory, file),
            Buffer.from(png.split(",")[1]!, "base64"),
          );
        },
      );
    }
    await page.route(/\/(imagery|terrain)\//, async (route) => {
      const path = new URL(route.request().url()).pathname;
      requests.push(path);
      const [, kind, ...coords] = path.replace(/\.png$/, "").split("/");
      const [z, x, y] = coords.map(Number) as [number, number, number];
      if (scenario === "block" && kind === "imagery" && z >= 14)
        return route.fulfill({ status: 404 });
      let body: Buffer;
      if (kind === "imagery") body = await imageTile(z, x, y);
      else if (scenario === "globe")
        body = await terrainTile(true, z, x, y, () => RAMP_BASE);
      else if (scenario === "missing" && z === 10)
        body = await sharp(Buffer.alloc(32 * 32 * 4), {
          raw: { width: 32, height: 32, channels: 4 },
        })
          .png()
          .toBuffer();
      else
        body = await terrainTile(
          true,
          z,
          x,
          y,
          (u, v) =>
            rampHeight(u, v) +
            (scenario === "wall" && u > mercatorX(RAMP_ORIGIN.longitude)
              ? 240
              : 0),
        );
      await route.fulfill({ body, contentType: "image/png" });
    });
    await page.goto(
      fixture.url("index.html?" + scenario + (directory ? "&capture" : "")),
    );
    const result = await page
      .locator("body:is([data-error],[data-result])")
      .evaluate((el) => {
        const { error, result } = (el as HTMLElement).dataset;
        if (error) throw new Error(error);
        return JSON.parse(result!) as NavigationRun;
      });
    if (directory)
      await writeFile(
        join(directory, "trace.json"),
        JSON.stringify({
          adapter: result.adapter,
          resources: result.resources,
          trace,
        }),
      );
    return result.frames;
  } finally {
    await page.close();
  }
};
type Sample = NavigationRun["frames"][number];
const useful = (frame: Sample, reference: Sample) =>
  frame.levels.filter((z, i) => z >= 0 && z >= reference.levels[i]! - 2)
    .length / reference.levels.length;
const degradedFrames = (samples: Sample[], reference: Sample) =>
  samples.flatMap((frame, i) => (useful(frame, reference) < 0.9 ? [i] : []));
const heightError = (frame: Sample) => Math.max(...frame.errors.map(Math.abs));

it("distinguishes a false wall, persistent overview and a single lost frame from a clear revisit", async () => {
  const path = await run("motion");
  const start = path.find((f) => f.name === "start" && f.stable)!;
  const end = path.at(-1)!;
  expect(start.levels.length).toBe(384);
  expect(Math.min(...start.levels)).toBeGreaterThan(2);
  expect(path.slice(path.indexOf(start)).every((f) => f.holes === 0)).toBe(
    true,
  );
  expect(end.levels.every((z, i) => z >= start.levels[i]!)).toBe(true);
  for (const frame of [start, end, (await run("missing")).at(-1)!]) {
    expect(frame.errors.length).toBe(frame.levels.length);
    expect(heightError(frame)).toBeLessThan(4);
  }
  const wall = (await run("wall")).at(-1)!;
  expect(heightError(wall)).toBeGreaterThan(100);
  const overview = (await run("overview")).at(-1)!;
  expect(overview.holes).toBe(0);
  expect(useful(overview, start)).toBeLessThan(0.1);
  // Replay the same camera pose with exactly one degraded frame.
  expect(degradedFrames([start, overview, end], start)).toEqual([1]);
  expect(degradedFrames([start, overview, overview, end], start)).toEqual([
    1, 2,
  ]);
  expect(
    degradedFrames(
      path.filter((f) => f.name === "return"),
      start,
    ),
  ).toEqual([]);
});

it("fills the camera focus with a limited first batch of imagery", async () => {
  const frame = (await run("limited")).at(-1)!;
  const center = frame.levels.filter(
    (_, i) => i % 24 >= 6 && i % 24 < 18 && i >= 96 && i < 288,
  );
  // The middle quarter should already have local detail before the rim.
  expect(center.filter((z) => z >= 14).length).toBeGreaterThanOrEqual(72);
  expect(frame.holes).toBe(0);
});

it("covers a large block with a shared raster preview when local detail is unavailable", async () => {
  const frame = (await run("block")).at(-1)!;
  expect(frame.levels.filter((z) => z >= 12).length).toBeGreaterThan(
    frame.levels.length * 0.8,
  );
  expect(frame.holes).toBe(0);
});

it("preserves focused detail under a limited imagery budget", async () => {
  const frame = (await run("budget")).at(-1)!;
  const center = frame.levels.filter(
    (_, i) => i % 48 >= 12 && i % 48 < 36 && i >= 384 && i < 1152,
  );
  expect(center.filter((z) => z === 15).length).toBeGreaterThan(
    center.length * 0.9,
  );
  expect(Math.min(...frame.levels)).toBeGreaterThanOrEqual(14);
  expect(frame.holes).toBe(0);
});

it("keeps nearby ground sharper than the horizon under an oblique imagery budget", async () => {
  const frame = (await run("oblique")).at(-1)!;
  // Sample ground just below the skyline and the entire bottom quarter.
  const distant = frame.levels.slice(11 * 48, 13 * 48);
  const nearby = frame.levels.slice(24 * 48);
  expect(nearby).toHaveLength(384);
  expect(Math.min(...distant)).toBeGreaterThan(2);
  expect(Math.max(...distant)).toBeLessThan(Math.min(...nearby));
  expect(nearby.filter((z) => z >= 14).length).toBeGreaterThan(
    nearby.length * 0.6,
  );
});

it("restores overhead detail after a globe-scale zoom reversal", async () => {
  const path = await run("globe");
  const start = path.find((f) => f.name === "start" && f.stable)!;
  const globe = path.find((f) => f.name === "out-12" && f.stable)!;
  const end = path.at(-1)!;
  const middle = (f: Sample) => f.levels[8 * 24 + 12]!;
  // Space is visible at the edges. The camera axis always intersects land.
  expect(path.slice(path.indexOf(start)).every((f) => middle(f) >= 0)).toBe(
    true,
  );
  expect(middle(start)).toBe(15);
  expect(middle(globe)).toBeGreaterThanOrEqual(0);
  expect(middle(globe)).toBeLessThan(6);
  expect(globe.levels[0]).toBe(-1);
  expect(end.levels).toEqual(start.levels);
});

it("keeps the newly exposed foreground sharp on the first frame of a continued pullback", async () => {
  const last = (await run("pullback")).at(-1)!;
  const foreground = last.levels.slice(-96);
  expect(last.holes).toBe(0);
  expect(Math.min(...foreground)).toBeGreaterThanOrEqual(14);
});

it("keeps regional imagery on the first frame of a four-level pullback", async () => {
  const last = (await run("regional")).at(-1)!;
  expect(Math.min(...last.levels)).toBeGreaterThanOrEqual(8);
});

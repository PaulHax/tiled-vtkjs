import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openFixturePage, type FixturePage } from "./fixturePage";

const TEST_LIMITS = { meanAbs: 0.4, over16: 0.012, over48: 0.006 };

const TEST_TILES = [
  { z: 14, x: 2621, y: 6331 },
  { z: 15, x: 5242, y: 12662 },
  { z: 16, x: 10485, y: 25326 },
];

type Stats = {
  meanAbs: number;
  over16: number;
  over48: number;
  max: number;
};
type ScenarioResult = {
  full: Stats;
  downsampled: Stats;
  zoom: number;
  dataTile: { z: number; x: number; y: number };
  firstPaintMs: number;
  repeatPaintMs: number;
  residentBytes: number;
  bucketBytes: number;
  draws: number;
  images?: Record<string, string>;
};

const dumpDirectory = process.env.TILED_VTKJS_VECTOR_PIXEL_DUMP;
let servedPage: FixturePage | undefined;
let tab: Page;
const browserErrors: string[] = [];

beforeAll(async () => {
  if (dumpDirectory) await mkdir(dumpDirectory, { recursive: true });
  servedPage = await openFixturePage({
    name: "vector-painter-browser",
    entry: "test/browser/vectorPainterPage.ts",
    html: {
      "index.html":
        '<!doctype html><meta charset="utf-8"><style>body{margin:0}</style><script type="module" src="./fixture.js"></script>',
    },
    at: "/",
    mounts: { "/maplibre": resolve("node_modules/maplibre-gl/dist") },
    files: {
      "/tiles/14/2621/6331.mvt": resolve("test/fixtures/vector/omt-z14.mvt"),
    },
  });
  tab = await servedPage.browser.newPage({
    viewport: { width: 512, height: 512 },
    deviceScaleFactor: 1,
  });
  // Missing adjacent tiles intentionally return 404.
  tab.on("pageerror", (cause) => browserErrors.push(cause.message));
  await tab.goto(servedPage.url());
  await tab.locator("body[data-ready]").waitFor({ state: "attached" });
}, 180_000);

afterAll(() => servedPage?.close());

const outputs: Record<string, ScenarioResult> = {};

afterAll(async () => {
  if (!dumpDirectory) return;
  const table = Object.fromEntries(
    Object.entries(outputs).map(([keyName, { images: _images, ...rest }]) => [
      keyName,
      rest,
    ]),
  );
  await writeFile(
    resolve(dumpDirectory, "results.json"),
    JSON.stringify(table, null, 2) + "\n",
  );
});

const fieldNames = [
  "background",
  "no background",
  "fill",
  "fill opacity",
  "fill outline",
  "fill translate",
  "butt miter",
  "round round",
  "square bevel",
  "thin lines",
  "dashes",
  "round dashes",
  "layer order",
];

const record = async (key: string, result: ScenarioResult) => {
  outputs[key] = result;
  if (dumpDirectory && result.images)
    for (const [kind, url] of Object.entries(result.images))
      await writeFile(
        resolve(dumpDirectory, `${key.replaceAll(" ", "-")}-${kind}.png`),
        Buffer.from(url.split(",")[1]!, "base64"),
      );
};

describe("MapLibre pixel parity", () => {
  it("includes every fixture in the comparison", async () => {
    expect(await tab.evaluate(() => (window as any).caseNames)).toEqual(
      fieldNames,
    );
  });

  for (const fieldName of fieldNames)
    for (const mapTile of TEST_TILES)
      it(`${fieldName} at z${mapTile.z}`, async () => {
        const observed = (await tab.evaluate(
          ([fieldName, mapTile, dump]) =>
            (window as any).runCase(fieldName, mapTile, dump),
          [fieldName, mapTile, Boolean(dumpDirectory)] as const,
        )) as ScenarioResult;
        await record(`${fieldName} z${mapTile.z}`, observed);
        expect(observed.zoom).toBe(mapTile.z);
        expect(observed.dataTile).toEqual(
          fieldName === "background"
            ? { z: 0, x: 0, y: 0 }
            : { z: 14, x: 2621, y: 6331 },
        );
        expect(observed.full.meanAbs).toBeLessThan(TEST_LIMITS.meanAbs);
        expect(observed.full.over16).toBeLessThan(TEST_LIMITS.over16);
        expect(observed.full.over48).toBeLessThan(TEST_LIMITS.over48);
        if (fieldName.endsWith("dashes"))
          expect(observed.full.meanAbs).toBeLessThan(0.1);
        expect(browserErrors).toEqual([]);
      });
});

/** At zoom 14.5, 724 CSS pixels span 512 output pixels. Dash scale uses zoom 14. */
for (const fieldName of ["dashes", "round dashes", "round round"])
  it(`${fieldName} at fractional zoom`, async () => {
    const observed = (await tab.evaluate(
      ([fieldName, mapTile, dump]) =>
        (window as any).runCase(fieldName, mapTile, dump, 724),
      [fieldName, TEST_TILES[0]!, Boolean(dumpDirectory)] as const,
    )) as ScenarioResult;
    await record(`${fieldName} z14.5`, observed);
    expect(observed.zoom).toBeCloseTo(14.5, 3);
    // Fills allow more variation than lines.
    expect(observed.full.meanAbs).toBeLessThan(0.1);
    expect(observed.full.over16).toBeLessThan(TEST_LIMITS.over16);
    expect(observed.full.over48).toBeLessThan(TEST_LIMITS.over48);
  });

it("frees every tile allocation", async () => {
  const observed = (await tab.evaluate(() => (window as any).residency())) as {
    base: number;
    loaded: number;
    released: number;
    repainted: number;
    end: number;
    repaintIdentical: boolean;
    emptyTransparentData: number;
  };
  expect(observed.emptyTransparentData).toBe(0);
  expect(observed.loaded).toBeGreaterThan(observed.base);
  expect(observed.released).toBe(observed.base);
  expect(observed.repainted).toBe(observed.loaded);
  expect(observed.end).toBe(observed.base);
  expect(observed.repaintIdentical).toBe(true);
});

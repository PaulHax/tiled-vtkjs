import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  compileStyleLayers,
  type StyleSpecification,
} from "../../src/vector/style/compileStyle";
import { buildVectorTileData } from "../../src/vector/tile/buildVectorTile";
import { collectPageFailures } from "./browserSession";
import { openFixturePage, type FixturePage } from "./fixturePage";

const FIXTURE_ROOT = resolve("test/fixtures/vector");
const TEST_TILE = { z: 14, x: 2621, y: 6331 };

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "vector-tile-worker-browser",
    entry: "test/browser/vectorTileWorkerPage.ts",
    html: {
      "index.html":
        '<!doctype html><output id="status"></output><script type="module" src="./fixture.js"></script>',
    },
    at: "/",
    mounts: { "/vector": FIXTURE_ROOT },
  });
}, 120_000);

afterAll(() => servedPage?.close());

const expectedValue = async () => {
  const mapStyle = JSON.parse(
    await readFile(resolve(FIXTURE_ROOT, "style/positron.json"), "utf8"),
  ) as StyleSpecification;
  const testData = buildVectorTileData(
    new Uint8Array(await readFile(resolve(FIXTURE_ROOT, "omt-z14.mvt"))),
    {
      layers: compileStyleLayers(mapStyle).layers,
      source: "openmaptiles",
      sourceZoom: { minzoom: 0, maxzoom: 14 },
      tile: TEST_TILE,
    },
  );
  const hash = (storage: ArrayBufferLike) =>
    createHash("sha256")
      .update(new Uint8Array(storage))
      .digest("hex")
      .slice(0, 16);
  return {
    tile: TEST_TILE,
    fills: testData.fills,
    lines: testData.lines,
    types: ["Int16Array", "ArrayBuffer", "Uint32Array", "Uint32Array"],
    hashes: {
      fillVertices: hash(testData.fillVertices.buffer),
      fillIndices: hash(testData.fillIndices.buffer),
      lineVertices: hash(testData.lineVertices),
      lineIndices: hash(testData.lineIndices.buffer),
    },
  };
};

it("separates the worker bundle and disconnects canceled builds", async () => {
  expect(
    (await readdir(servedPage!.directory, { recursive: true })).some((name) =>
      /^assets\/vectorTile\.worker-.*\.js$/.test(name),
    ),
  ).toBe(true);
  const page = await servedPage!.browser.newPage();
  const issues = collectPageFailures(page);
  try {
    await page.goto(servedPage!.url());
    const statusElement = page.locator("#status", { hasText: /done|error/ });
    await statusElement.waitFor();
    expect(await statusElement.textContent()).toBe("done");
    const result = JSON.parse(
      (await statusElement.getAttribute("data-result"))!,
    );
    const mapTile = await expectedValue();
    expect(mapTile.fills.length).toBeGreaterThan(0);
    expect(result).toEqual({
      plain: mapTile,
      inflated: mapTile,
      after: mapTile,
      // Transfer request bytes to the worker.
      detachedAfterPost: 0,
      pendingBeforeAbort: 1,
      pendingAfterAbort: 0,
      cancelled: true,
      early: true,
      pendingAtEnd: 0,
      disposed: "AbortError",
    });
    expect(issues).toEqual([]);
  } finally {
    await page.close();
  }
});

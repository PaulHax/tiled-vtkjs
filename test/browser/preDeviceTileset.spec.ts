import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  FIXTURE_CODEC_TILES,
  generateTiles3dFixture,
  type FixtureTile,
  type FixtureTileset,
} from "../../scripts/generateTiles3dFixture.ts";
import { openFixturePage, type FixturePage } from "./fixturePage";

let servedPage: FixturePage | undefined;
let tileSet = "";
const tileContent = `content/${FIXTURE_CODEC_TILES.ktx2}.glb`;

beforeAll(async () => {
  tileSet = await mkdtemp(resolve(tmpdir(), "pre-device-tileset-"));
  await generateTiles3dFixture(tileSet);
  const { root: rootNode } = JSON.parse(
    await readFile(resolve(tileSet, "tileset.json"), "utf8"),
  ) as FixtureTileset;
  const find = (mapTile: FixtureTile): FixtureTile | undefined =>
    mapTile.content.uri === tileContent
      ? mapTile
      : mapTile.children?.map(find).find(Boolean);
  const leaf = find(rootNode)!;
  await writeFile(
    resolve(tileSet, "ktx2.json"),
    JSON.stringify({
      asset: { version: "1.1" },
      geometricError: 0,
      root: {
        boundingVolume: leaf.boundingVolume,
        geometricError: 0,
        refine: "REPLACE",
        content: { uri: tileContent },
      },
    }),
  );
  servedPage = await openFixturePage({
    name: "pre-device-tileset",
    entry: "test/browser/preDeviceTilesetPage.ts",
    html: {
      "index.html": `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div>
<script type="module" src="./fixture.js"></script>`,
    },
    mounts: { "/dist": resolve("dist"), "/tiles": tileSet },
  });
}, 180_000);

afterAll(async () => {
  await servedPage?.close();
  if (tileSet) await rm(tileSet, { recursive: true, force: true });
});

const settledBytes = async (tab: Page) => {
  await tab
    .locator("body:is([data-settled],[data-error])")
    .waitFor({ state: "attached" });
  expect(await tab.locator("body").getAttribute("data-error")).toBeNull();
  return JSON.parse(
    (await tab.locator("body").getAttribute("data-settled"))!,
  ) as Record<string, number>;
};

it("uploads prefetched tiles in the negotiated formats", async () => {
  const opened = await servedPage!.browser.newPage();
  let deviceReady: Record<string, number>;
  try {
    await opened.goto(servedPage!.url("index.html"));
    deviceReady = await settledBytes(opened);
  } finally {
    await opened.close();
  }

  const tab = await servedPage!.browser.newPage();
  try {
    await tab.addInitScript(() => {
      const graphics = navigator.gpu;
      const pendingRequest = graphics.requestAdapter.bind(graphics);
      const { promise: released, resolve: release } =
        Promise.withResolvers<void>();
      (window as unknown as { releaseAdapter: () => void }).releaseAdapter =
        release;
      graphics.requestAdapter = async (config) => {
        await released;
        return pendingRequest(config);
      };
    });
    const mapTile = tab.waitForResponse((reply) =>
      reply.url().endsWith(tileContent),
    );
    await tab.goto(servedPage!.url("index.html"));
    expect((await mapTile).status()).toBe(200);
    await tab.evaluate(() =>
      (window as unknown as { releaseAdapter: () => void }).releaseAdapter(),
    );
    const beforeDevice = await settledBytes(tab);
    // Check the formats of the allocated textures.
    expect(beforeDevice.ktx2).toBeGreaterThan(0);
    expect(beforeDevice).toEqual(deviceReady);
  } finally {
    await tab.close();
  }
});

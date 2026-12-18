import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  SURFACE_FIXTURE_HTML,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "surface-coverage",
    entry: "test/browser/surfaceCoveragePage.ts",
    html: {
      "index.html": SURFACE_FIXTURE_HTML,
    },
  });
});

afterAll(() => servedPage?.close());

const rawData = (dimension: number, pixel: readonly number[]) =>
  sharp(Buffer.alloc(dimension * dimension * 3).fill(Buffer.from(pixel)), {
    raw: { width: dimension, height: dimension, channels: 3 },
  })
    .png()
    .toBuffer();

// Flat terrain isolates changes in level.
const flatTerrain = rawData(32, [128, 0, 0]);
const imageryByLevel = Array.from({ length: 16 }, (_, z) =>
  rawData(64, [16 + 14 * z, 160, 90]),
);

type Result = {
  covered: boolean;
  frames: number;
  holes: number;
  fullDetail: number;
};

const sceneView = async (testCase: string) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 192, height: 128 },
  });
  const tileRequests: string[] = [];
  try {
    await tab.route(/\/(terrain|imagery)\//, async (intercept) => {
      const filePath = new URL(intercept.request().url()).pathname;
      tileRequests.push(filePath.replace(/\.png$/, ""));
      await intercept.fulfill({
        body: await (filePath.startsWith("/terrain/")
          ? flatTerrain
          : imageryByLevel[Number(filePath.split("/")[2])]!),
        contentType: "image/png",
      });
    });
    await tab.goto(servedPage!.url(`index.html?scenario=${testCase}`));
    const responseBody = tab.locator("body");
    await tab
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    const cause = await responseBody.getAttribute("data-error");
    if (cause) throw new Error(cause);
    const observed = JSON.parse(
      (await responseBody.getAttribute("data-result"))!,
    ) as Result;
    return { ...observed, requests: tileRequests.sort() };
  } finally {
    await tab.close();
  }
};

it.each(["polar", "startup", "zoom-in", "zoom-out", "pan", "turn"])(
  "leaves no gaps during %s",
  async (testCase) => {
    const observed = await sceneView(testCase);
    expect(observed.covered).toBe(true);
    expect(observed.holes).toBe(0);
  },
);

it("fills the oblique startup view with detailed imagery within the request budget", async () => {
  const { requests: tileRequests, fullDetail } = await sceneView("startup");
  expect(fullDetail).toBeGreaterThan(0.85);
  expect(tileRequests).toEqual(IDLE_REQUESTS);
  const tileSet = tileRequests.map((filePath) => {
    const [, kind, z, x, y] = filePath.split("/");
    return { kind: kind!, z: Number(z), x: Number(x), y: Number(y) };
  });
  type Tile = (typeof tileSet)[number];
  const within = (first: Tile, second: Tile) =>
    first.z >= second.z &&
    first.x >> (first.z - second.z) === second.x &&
    first.y >> (first.z - second.z) === second.y;
  const elevation = tileSet.filter((mapTile) => mapTile.kind === "terrain");
  // Exclude the world and regional previews from local detail checks.
  const imageryLayer = tileSet.filter(
    (mapTile) => mapTile.kind === "imagery" && mapTile.z > 8,
  );
  // The chain includes the root and every fourth level from the bottom.
  const chain = (mapTile: Tile) =>
    mapTile.z === 0 || (15 - mapTile.z) % 4 === 0;
  expect(
    elevation.filter(
      (mapTile) =>
        !imageryLayer.some(
          (other) => within(other, mapTile) || within(mapTile, other),
        ),
    ),
  ).toEqual([]);
  expect(
    elevation.filter(
      (mapTile) =>
        !chain(mapTile) &&
        !imageryLayer.some(
          (other) =>
            (other.z === mapTile.z + 1 && within(other, mapTile)) ||
            within(mapTile, other),
        ),
    ),
  ).toEqual([]);
});

const IDLE_REQUESTS = [
  "/imagery/0/0/0",
  "/imagery/1/1/0",
  "/imagery/10/526/338",
  "/imagery/12/2104/1352",
  "/imagery/13/4208/2704",
  "/imagery/13/4208/2705",
  "/imagery/13/4209/2704",
  "/imagery/13/4209/2705",
  "/imagery/13/4210/2704",
  "/imagery/13/4210/2705",
  "/imagery/15/16836/10822",
  "/imagery/15/16836/10823",
  "/imagery/15/16837/10822",
  "/imagery/15/16837/10823",
  "/imagery/15/16837/10824",
  "/imagery/15/16838/10820",
  "/imagery/15/16838/10821",
  "/imagery/15/16838/10822",
  "/imagery/15/16838/10823",
  "/imagery/15/16838/10824",
  "/imagery/15/16839/10820",
  "/imagery/15/16839/10821",
  "/imagery/15/16839/10822",
  "/imagery/15/16839/10823",
  "/imagery/15/16839/10824",
  "/imagery/15/16840/10822",
  "/imagery/15/16840/10823",
  "/imagery/15/16840/10824",
  "/imagery/15/16841/10822",
  "/imagery/15/16841/10823",
  "/imagery/2/2/1",
  "/imagery/8/131/84",
  "/terrain/0/0/0",
  "/terrain/11/1052/676",
  "/terrain/12/2105/1352",
  "/terrain/13/4208/2704",
  "/terrain/13/4208/2705",
  "/terrain/13/4209/2704",
  "/terrain/13/4209/2705",
  "/terrain/13/4210/2704",
  "/terrain/13/4210/2705",
  "/terrain/14/8418/5411",
  "/terrain/14/8418/5412",
  "/terrain/14/8419/5410",
  "/terrain/14/8419/5411",
  "/terrain/14/8419/5412",
  "/terrain/14/8420/5411",
  "/terrain/14/8420/5412",
  "/terrain/3/4/2",
  "/terrain/7/65/42",
];

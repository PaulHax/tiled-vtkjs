import { terrainTile } from "./surfaceTiles";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  SURFACE_FIXTURE_HTML,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";
import { mercatorX, mercatorY, rampHeight } from "./reliefRamp";

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "surface-relief",
    entry: "test/browser/surfaceReliefPage.ts",
    html: {
      "index.html": SURFACE_FIXTURE_HTML,
    },
  });
});

afterAll(() => servedPage?.close());

const MAX_HEIGHT_ZOOM = 10;
const MIN_ERROR = 4;

const imageryLayer = sharp(
  Buffer.alloc(64 * 64 * 3).fill(Buffer.from([40, 160, 90])),
  {
    raw: { width: 64, height: 64, channels: 3 },
  },
)
  .png()
  .toBuffer();

type PickResult = {
  x: number;
  y: number;
  tileZoom?: number;
  patchZoom?: number;
  longitude?: number;
  latitude?: number;
  height?: number;
};
type Result = {
  covered: boolean;
  holes: number;
  groundBackground: number;
  picks: PickResult[];
};

const sceneView = async (testCase: string, blocked?: string) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 192, height: 128 },
  });
  try {
    await tab.route(/\/(terrain|imagery)\//, async (intercept) => {
      const filePath = new URL(intercept.request().url()).pathname;
      if (filePath === blocked) return;
      const [, kind, z, x, y] = filePath.replace(/\.png$/, "").split("/");
      await intercept.fulfill({
        body: await (kind === "terrain"
          ? terrainTile(true, Number(z), Number(x), Number(y))
          : imageryLayer),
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
    return JSON.parse(
      (await responseBody.getAttribute("data-result"))!,
    ) as Result;
  } finally {
    await tab.close();
  }
};

it.each(["startup", "zoom-in", "pan", "turn"])(
  "keeps adjacent patches joined past max zoom during %s",
  async (testCase) => {
    const { covered, holes, picks: hits } = await sceneView(testCase);
    expect(covered).toBe(true);
    expect(holes).toBe(0);
    expect(hits.filter((pick) => pick.height === undefined)).toEqual([]);
    expect(Math.max(...hits.map((pick) => pick.tileZoom!))).toBeGreaterThan(
      MAX_HEIGHT_ZOOM,
    );
    const missCount = hits.filter(
      ({ longitude: lon, latitude: lat, height }) =>
        Math.abs(height! - rampHeight(mercatorX(lon!), mercatorY(lat!))) >
        MIN_ERROR,
    );
    expect(missCount).toEqual([]);
  },
);

it("closes gaps where provisional ground meets loaded terrain", async () => {
  // Delay the eastern tile adjacent to the seam.
  const { groundBackground } = await sceneView(
    "held-neighbour",
    "/terrain/6/33/21.png",
  );
  expect(groundBackground).toBe(0);
});

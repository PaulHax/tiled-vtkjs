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
  visible: number;
  walls: number;
  centre: number;
  covered: boolean;
  holes: number;
  groundBackground: number;
  picks: PickResult[];
};

const elevation = async (testCase: string, z: number, x: number, y: number) => {
  if (testCase.startsWith("plateau")) {
    if (testCase === "plateau-held-border") {
      return sharp({
        create: {
          width: 32,
          height: 32,
          channels: 4,
          background: {
            r: z === 10 ? 131 : 128,
            g: z === 10 ? 32 : 0,
            b: 0,
            alpha: 1,
          },
        },
      })
        .png()
        .toBuffer();
    }
    // A coastal overview has valid water in the west but no data under the camera.
    if (testCase.startsWith("plateau-held-coast") && z === 6) {
      // With 29 columns, only the western edge of the delayed tile has samples.
      const waterColumns = testCase.endsWith("-edge") ? 29 : 8;
      const pixels = Buffer.alloc(32 * 32 * 4);
      for (let row = 0; row < 32; row++)
        for (let col = 0; col < waterColumns; col++) {
          const index = (row * 32 + col) * 4;
          pixels[index] = 128;
          pixels[index + 3] = 255;
        }
      return sharp(pixels, { raw: { width: 32, height: 32, channels: 4 } })
        .png()
        .toBuffer();
    }
    const gap =
      testCase === "plateau-held-overview"
        ? z !== 6
        : !["plateau", "plateau-failed", "plateau-offline"].includes(
            testCase,
          ) &&
          (z < MAX_HEIGHT_ZOOM ||
            (x === 526 &&
              (y === 338 || (testCase === "plateau-pair" && y === 337))));
    return sharp({
      create: {
        width: 32,
        height: 32,
        channels: 4,
        background: { r: 131, g: 32, b: 0, alpha: gap ? 0 : 1 },
      },
    })
      .png()
      .toBuffer();
  }
  const tile = await terrainTile(true, z, x, y);
  if (
    z !== MAX_HEIGHT_ZOOM ||
    !["missing-dem", "partial-dem"].includes(testCase)
  )
    return tile;
  const {
    data,
    info: { width, height },
  } = await sharp(tile)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  // The camera center crosses column 7 on the finest tile.
  const missing = testCase === "missing-dem" ? width : 7;
  for (let row = 0; row < height; row++)
    for (let col = 0; col < missing; col++)
      data[(row * width + col) * 4 + 3] = 0;
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
};

const sceneView = async (testCase: string, blocked?: string) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 192, height: 128 },
  });
  try {
    let held = false;
    await tab.route(/\/(terrain|imagery)\//, async (intercept) => {
      const filePath = new URL(intercept.request().url()).pathname;
      if (filePath === blocked) {
        held = true;
        return;
      }
      const [, kind, z, x, y] = filePath.replace(/\.png$/, "").split("/");

      if (
        kind === "terrain" &&
        (testCase === "plateau-offline" ||
          (testCase === "plateau-held-overview" && Number(z) > 6) ||
          (testCase === "plateau-failed" && Number(z) > 2))
      )
        return intercept.fulfill({ status: 404 });
      await intercept.fulfill({
        body: await (kind === "terrain"
          ? elevation(testCase, Number(z), Number(x), Number(y))
          : testCase === "plateau-held-border"
            ? stripes
            : testCase.startsWith("plateau")
              ? marker(Number(z), Number(y))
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
    if (blocked) expect(held).toBe(true);
    return JSON.parse(
      (await responseBody.getAttribute("data-result"))!,
    ) as Result;
  } finally {
    await tab.close();
  }
};

it.each(["startup", "zoom-in", "pan", "turn", "missing-dem", "partial-dem"])(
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

// The north/south color boundary passes between the intersections of the
// center ray with the ellipsoid and with the 800 m plateau.
const marker = (z: number, y: number) => {
  const pixels = Buffer.alloc(64 * 64 * 3);
  for (let row = 0; row < 64; row++) {
    pixels.fill(
      (y + (row + 0.5) / 64) * 2 ** (10 - z) > 338.25 ? 224 : 32,
      row * 192,
      (row + 1) * 192,
    );
  }
  return sharp(pixels, { raw: { width: 64, height: 64, channels: 3 } })
    .png()
    .toBuffer();
};

it.each(["plateau-gap", "plateau-pair", "plateau-plane"])(
  "drapes imagery over %s without reporting inferred heights",
  async (scenario) => {
    const known = await sceneView("plateau");
    const gap = await sceneView(scenario);

    expect(known.centre).toBe(224);
    expect(gap.centre).toBe(known.centre);
    expect(gap.picks.some((p) => p.height === undefined)).toBe(true);
    expect(gap.picks.some((p) => Math.abs(p.height! - 800) < 1)).toBe(true);
  },
);

it("uses the measured parent when finer terrain requests fail", async () => {
  const frame = await sceneView("plateau-failed");
  expect(frame.centre).toBe(224);
  expect(frame.picks.some((p) => Math.abs(p.height! - 800) < 20)).toBe(true);
});

it("keeps the display estimate out of picks when all terrain requests fail", async () => {
  const frame = await sceneView("plateau-offline");
  expect(frame.centre).toBe(32);
  expect(frame.picks.length).toBeGreaterThan(0);
  expect(frame.picks.every((p) => p.height === undefined)).toBe(true);
});

it.each(["6/32/21", "10/526/338"])(
  "keeps imagery on the plateau while %s is pending",
  async (key) => {
    const frame = await sceneView("plateau-held", "/terrain/" + key + ".png");
    expect(frame.centre).toBe(224);
    if (key.startsWith("10/"))
      expect(frame.picks.some((p) => p.height === undefined)).toBe(true);
  },
);

it.each(["plateau-held-coast", "plateau-held-coast-edge"])(
  "keeps delayed land above water without a measured overview triangle in %s",
  async (scenario) => {
    const frame = await sceneView(scenario, "/terrain/10/526/338.png");
    expect(frame.centre).toBe(224);
    expect(frame.picks.some((p) => p.height === undefined)).toBe(true);
  },
);

it("retains the measured intermediate plateau when a broader overview is pending and detail is unavailable", async () => {
  const frame = await sceneView("plateau-held-overview", "/terrain/2/2/1.png");
  expect(frame.centre).toBe(224);
  expect(frame.picks.some((p) => Math.abs(p.height! - 800) < 20)).toBe(true);
});

// Rows change color continuously on the ground. Projecting a single row
// onto a vertical face instead produces long constant-color columns.
const stripes = sharp(
  Buffer.from(
    Array.from({ length: 64 * 64 * 3 }, (_, i) =>
      i % 3 === 0 ? 12 + Math.floor(i / 192) * 3 : 140,
    ),
  ),
  { raw: { width: 64, height: 64, channels: 3 } },
)
  .png()
  .toBuffer();
it("keeps oblique imagery continuous across a delayed elevation boundary", async () => {
  const frame = await sceneView(
    "plateau-held-border",
    "/terrain/10/526/338.png",
  );
  expect(frame.visible).toBe(128);
  expect(frame.walls).toBe(0);
});

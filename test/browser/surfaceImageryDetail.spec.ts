import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  SURFACE_FIXTURE_HTML,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";
import { terrainTile, levelColor } from "./surfaceTiles";

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "surface-imagery-detail",
    entry: "test/browser/surfaceImageryDetailPage.ts",
    html: {
      "index.html": SURFACE_FIXTURE_HTML,
    },
  });
});

afterAll(() => servedPage?.close());

const RASTER_TILE_PIXELS = 64;
const MAX_RASTER_ZOOM = 18;
const DISTANCE_FALLOFF = 1.65;
const MIN_VIEW_COSINE = Math.cos((85 * Math.PI) / 180);
const EQUATOR_LENGTH = 40075016.686;

const imageryLevel = ([r, g, b]: readonly number[]) => {
  for (let zoomLevel = 0; zoomLevel <= MAX_RASTER_ZOOM; zoomLevel += 1) {
    const [lr, lg, lb] = levelColor(zoomLevel);
    if (
      Math.abs(r! - lr!) <= 2 &&
      Math.abs(g! - lg!) <= 2 &&
      Math.abs(b! - lb!) <= 2
    )
      return zoomLevel;
  }
  return undefined;
};

const imageryTile = (zoomLevel: number) => {
  const [r, g, b] = levelColor(zoomLevel);
  return sharp({
    create: {
      width: RASTER_TILE_PIXELS,
      height: RASTER_TILE_PIXELS,
      channels: 3,
      background: { r: r!, g: g!, b: b! },
    },
  })
    .png()
    .toBuffer();
};

type Coordinate = {
  x: number;
  y: number;
  rgb: number[];
  distance: number;
  latitude: number;
  cosine: number;
};

const settledView = async (terrain: string, pitch: number) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 192, height: 128 },
    deviceScaleFactor: 1,
  });
  try {
    await tab.route(/\/(terrain|imagery)\//, async (intercept) => {
      const filePath = new URL(intercept.request().url()).pathname;
      const [, kind, z, x, y] = filePath.replace(/\.png$/, "").split("/");
      await intercept.fulfill({
        body: await (kind === "terrain"
          ? terrainTile(terrain === "relief", Number(z), Number(x), Number(y))
          : imageryTile(Number(z))),
        contentType: "image/png",
      });
    });
    await tab.goto(
      servedPage!.url(
        `index.html?ground=${terrain}&tilt=${pitch}&maxZoom=${MAX_RASTER_ZOOM}`,
      ),
    );
    const responseBody = tab.locator("body");
    await tab
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    const cause = await responseBody.getAttribute("data-error");
    if (cause) throw new Error(cause);
    return JSON.parse((await responseBody.getAttribute("data-result"))!) as {
      focal: number;
      points: Coordinate[];
    };
  } finally {
    await tab.close();
  }
};

// Scale ground texel width by focal length divided by camera distance.
const detail = (focal: number, position: Coordinate) => {
  const drawn = imageryLevel(position.rgb);
  const exact = Math.log2(
    (Math.cos(position.latitude) * EQUATOR_LENGTH * focal) /
      (RASTER_TILE_PIXELS * position.distance),
  );
  const required = Math.max(0, Math.min(MAX_RASTER_ZOOM, Math.ceil(exact)));
  const distanceFalloff = Math.floor(
    -DISTANCE_FALLOFF * Math.log2(Math.max(MIN_VIEW_COSINE, position.cosine)),
  );
  return {
    x: position.x,
    y: position.y,
    drawn,
    needed: required,
    falloff: distanceFalloff,
  };
};

it.each([
  ["flat", 0],
  ["flat", 50],
  ["flat", 60],
  ["relief", 0],
  ["relief", 50],
  ["relief", 60],
])(
  "samples %s terrain at screen resolution at %i degrees",
  async (terrain, pitch) => {
    const { focal: focalLength, points: vertices } = await settledView(
      terrain,
      pitch,
    );
    const samples = vertices.map((position) => detail(focalLength, position));
    expect(samples.length).toBeGreaterThan(100);
    expect(
      new Set(samples.map(({ needed: required }) => required)).size,
    ).toBeGreaterThan(pitch ? 3 : 1);
    expect(
      samples.filter(({ falloff: distanceFalloff }) => distanceFalloff === 0)
        .length,
    ).toBeGreaterThan(20);
    expect(
      samples.filter(({ drawn: visible }) => visible === undefined),
    ).toEqual([]);
    expect(
      samples.filter(
        ({ drawn: visible, needed: required, falloff }) =>
          visible! < required - falloff,
      ),
      "far imagery too coarse",
    ).toEqual([]);
    expect(
      samples.filter(
        ({ drawn: visible, needed: required }) => visible! > required + 1,
      ),
      "imagery over one level too fine",
    ).toEqual([]);
  },
);

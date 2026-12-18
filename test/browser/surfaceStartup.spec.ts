import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  SURFACE_FIXTURE_HTML,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";
import { levelColor, PRIOR_HEIGHT } from "./surfaceStartup";

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "surface-startup",
    entry: "test/browser/surfaceStartupPage.ts",
    html: {
      "index.html": SURFACE_FIXTURE_HTML,
    },
  });
});

afterAll(() => servedPage?.close());

const solid = (dimension: number, pixel: readonly number[]) =>
  sharp(Buffer.alloc(dimension * dimension * 3).fill(Buffer.from(pixel)), {
    raw: { width: dimension, height: dimension, channels: 3 },
  })
    .png()
    .toBuffer();

const terrainAt = (terrainHeight: number) => {
  const sample = terrainHeight + 32768;
  return solid(32, [
    Math.floor(sample / 256),
    Math.floor(sample) % 256,
    Math.floor((sample - Math.floor(sample)) * 256),
  ]);
};

const imageryLevel = (pixel: readonly number[]) => {
  for (let pixelZ = 0; pixelZ <= 15; pixelZ += 1)
    if (
      levelColor(pixelZ).every(
        (component, i) => Math.abs(component - pixel[i]!) < 4,
      )
    )
      return pixelZ;
};

type TestProbe = { centre: number[]; heights: (number | null)[] };
type TestFixture = {
  requests(): string[];
  release(except: readonly string[]): number;
  probe(): TestProbe;
  colors(): Record<string, number>;
};
type Quiet = TestProbe & { holes: number; covered: boolean };

const ROOT_TILE = "0/0/0";

const tileColor = (tileIndex: number) =>
  [tileIndex, tileIndex >> 3, tileIndex >> 6].map(
    (bits) => 16 + 32 * (bits % 8),
  );

type View = Readonly<{
  target?: number;
  /** Degrees away from nadir. */
  tilt?: number;
  tileColors?: boolean;
}>;

const openView = async (
  terrainHeight: number,
  imageryLayer: "raster" | "painted",
  sceneView: View = {},
) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: 192, height: 128 },
  });
  const terrain = terrainAt(terrainHeight);
  const rasterTiles: string[] = [];
  await tab.route(/\/(terrain|imagery)\//, async (intercept) => {
    const filePath = new URL(intercept.request().url()).pathname;
    const [, kind, z, x, y] = filePath.split("/");
    const mapTile = `${z}/${x}/${y!.replace(/\.png$/, "")}`;
    if (kind === "imagery") rasterTiles.push(mapTile);
    await intercept.fulfill({
      body: await (kind === "terrain"
        ? terrain
        : solid(
            64,
            sceneView.tileColors
              ? tileColor(rasterTiles.indexOf(mapTile))
              : levelColor(Number(z)),
          )),
      contentType: "image/png",
    });
  });
  const params = new URLSearchParams({ imagery: imageryLayer });
  if (sceneView.target !== undefined)
    params.set("target", String(sceneView.target));
  if (sceneView.tilt !== undefined) params.set("tilt", String(sceneView.tilt));
  await tab.goto(servedPage!.url(`index.html?${params}`));
  const responseBody = tab.locator("body");
  const invocation = <T>(
    fieldName: keyof TestFixture,
    ...args: readonly unknown[]
  ): Promise<T> =>
    tab.evaluate(
      ([fieldName, args]) =>
        (
          (window as unknown as { fixture: Record<string, Function> }).fixture[
            fieldName
          ] as (...args: readonly unknown[]) => T
        )(...args),
      [fieldName, args] as const,
    );
  const quiet = async (frameState = 0): Promise<Quiet> => {
    await tab.waitForFunction(
      (updated) =>
        document.body.dataset.error ||
        Number(document.body.dataset.quiet) > updated,
      frameState,
    );
    const cause = await responseBody.getAttribute("data-error");
    if (cause) throw new Error(cause);
    return {
      ...(await invocation<TestProbe>("probe")),
      holes: Number(await responseBody.getAttribute("data-holes")),
      covered: (await responseBody.getAttribute("data-covered")) === "true",
    };
  };
  return {
    page: tab,
    quiet,
    imageryTiles: rasterTiles,
    colors: () => invocation<Record<string, number>>("colors"),
    requests: () => invocation<string[]>("requests"),
    release: (except: readonly string[] = []) =>
      invocation<number>("release", except),
  };
};

it.each(["raster", "painted"] as const)(
  "renders %s imagery while elevation loads",
  async (imageryLayer) => {
    const {
      page: tab,
      quiet,
      release,
    } = await openView(PRIOR_HEIGHT, imageryLayer);
    try {
      const blocked = await quiet();
      expect(blocked.covered).toBe(true);
      expect(blocked.holes).toBe(0);
      const level = imageryLevel(blocked.centre);
      const stableFrame = await quiet(await release());
      expect(imageryLevel(stableFrame.centre)).toBe(level);
      expect(level).toBeGreaterThan(10);
    } finally {
      await tab.close();
    }
  },
);

it("groups elevation fetches", async () => {
  const {
    page: tab,
    quiet,
    requests: tileRequests,
    release,
  } = await openView(PRIOR_HEIGHT, "raster");
  try {
    await quiet();
    const firstItem = (await tileRequests()).sort();
    await quiet(await release());
    expect((await tileRequests()).sort()).toEqual(firstItem);
  } finally {
    await tab.close();
  }
});

it("keeps the map covered while elevation changes", async () => {
  const flatTop = PRIOR_HEIGHT + 100;
  const { page: tab, quiet, release } = await openView(flatTop, "raster");
  try {
    const flat = await quiet();
    const level = imageryLevel(flat.centre);
    expect(level).toBeGreaterThan(10);
    for (const terrainHeight of flat.heights)
      expect(Math.abs(terrainHeight! - PRIOR_HEIGHT)).toBeLessThan(1);
    // Relief requires root elevation even with complete descendants.
    const pending = await quiet(await release([ROOT_TILE]));
    expect(pending.heights).toEqual(flat.heights);
    const raised = await quiet(await release());
    expect(raised.holes).toBe(0);
    expect(imageryLevel(raised.centre)).toBe(level);
    for (const terrainHeight of raised.heights)
      expect(Math.abs(terrainHeight! - flatTop)).toBeLessThan(1);
  } finally {
    await tab.close();
  }
});

it("draws cached imagery while elevation loads", async () => {
  const raised = PRIOR_HEIGHT + 150;
  const {
    page: tab,
    quiet,
    release,
    imageryTiles: rasterTiles,
    colors: palette,
  } = await openView(raised, "raster", {
    target: raised,
    tilt: 30,
    tileColors: true,
  });
  try {
    const blocked = await quiet();
    expect(blocked.covered).toBe(true);
    expect(blocked.holes).toBe(0);
    const requested = [...rasterTiles];
    const stableFrame = await quiet(await release());
    expect(stableFrame.holes).toBe(0);
    expect(new Set(rasterTiles).size).toBe(rasterTiles.length);
    const visibleFrame = Object.keys(await palette()).map((keyName) =>
      keyName.split(",").map(Number),
    );
    const unseen = requested.filter((mapTile, tileIndex) => {
      const rgb = tileColor(tileIndex);
      return (
        Number(mapTile.split("/")[0]) > 2 &&
        !visibleFrame.some((pixel) =>
          pixel.every((component, i) => Math.abs(component - rgb[i]!) < 8),
        )
      );
    });
    // The regional preview covers this view only during a large pullback.
    // All local imagery must be visible once elevation settles.
    expect(unseen).toEqual(["8/131/84"]);
  } finally {
    await tab.close();
  }
});

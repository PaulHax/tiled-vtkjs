import {
  browserFor,
  closeBrowsers,
  paintedFrame,
  waitForSceneFrame,
} from "./browserSession";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Browser, Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOSTED_POINT_CLOUDS } from "../../examples/vtk/scene/sceneCatalog";
import { GAUSSIAN_CITY } from "../../examples/vtk/scene/gaussian";
import { AMSTERDAM } from "../../examples/vtk/scene/places";
import { globeAssets } from "../../examples/vtk/webgpu/globeAssets";
import { geodeticFromDegrees } from "../../src/core/ellipsoid";
import { startStaticServer, type StaticServer } from "./server";
import {
  captureWebGpuFramePixels,
  type CanvasFramePixels,
} from "./webgpuFramePixels";

let browser: Browser;
let server: StaticServer;
const cors = { "access-control-allow-origin": "*" };
const viewport = { width: 1060, height: 740 };

beforeAll(async () => {
  server = await startStaticServer({
    "/fixtures": resolve("test/fixtures"),
    "/": resolve(process.env.TILED_VTKJS_EXPLORER_DIST ?? "examples/vtk/dist"),
  });
  browser = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  await server?.close();
});

const terrainDirectory =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
const autzenLocation = [-123.06874946, 44.05625002] as const;

const addTerrainRoutes = async (page: Page) => {
  const encodeHeight = (height: number) => {
    const value = Math.round((32768 + height) * 256);
    return Buffer.from([value >> 16, value >> 8, value]);
  };
  const png = (pixels: Buffer) =>
    sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } })
      .png()
      .toBuffer();
  const uniform = (height: number) =>
    png(Buffer.alloc(256 * 256 * 3, encodeHeight(height)));
  const [seaLevel, luxembourg] = await Promise.all([uniform(0), uniform(470)]);
  const autzenTiles = new Map<string, Promise<Buffer>>();
  await page.route(terrainDirectory + "/**", (route) => {
    const [zoom, x, y] = new URL(route.request().url()).pathname
      .split("/")
      .slice(-3)
      .map(parseFloat);
    const world = 2 ** zoom!;
    const longitude = ((x! + 0.5) / world) * 360 - 180;
    const latitude =
      (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y! + 0.5)) / world))) * 180) /
      Math.PI;
    let body: Buffer | Promise<Buffer> = seaLevel;
    if (Math.abs(longitude - 6) < 1 && Math.abs(latitude - 49.8) < 1)
      body = luxembourg;
    if (
      Math.abs(longitude - autzenLocation[0]) < 1 &&
      Math.abs(latitude - autzenLocation[1]) < 1
    ) {
      const key = [zoom, x].join("/");
      let tile = autzenTiles.get(key);
      if (!tile) {
        const pixelsPerWorld = world * 256;
        const center = ((autzenLocation[0] + 180) / 360) * pixelsPerWorld;
        const metersPerPixel =
          (Math.cos((autzenLocation[1] * Math.PI) / 180) *
            2 *
            Math.PI *
            6378137) /
          pixelsPerWorld;
        const row = Buffer.alloc(256 * 3);
        for (let column = 0; column < 256; column++) {
          const east = (x! * 256 + column + 0.5 - center) * metersPerPixel;
          const height = 123 - 55 * Math.min(1, (east / 150) ** 2);
          row.set(encodeHeight(height), column * 3);
        }
        tile = png(Buffer.alloc(256 * row.length, row));
        autzenTiles.set(key, tile);
      }
      body = tile;
    }
    return Promise.resolve(body).then((png) =>
      route.fulfill({ body: png, contentType: "image/png", headers: cors }),
    );
  });
};

const addMapRoutes = async (page: Page) => {
  await addTerrainRoutes(page);
  const tile = (r: number, g: number, b: number) =>
    sharp({
      create: { width: 256, height: 256, channels: 3, background: { r, g, b } },
    })
      .png()
      .toBuffer();
  const [north, south, regional, usgs] = await Promise.all([
    tile(35, 63, 186),
    tile(65, 28, 181),
    tile(41, 155, 53),
    tile(36, 168, 179),
  ]);
  const root = await sharp(north)
    .composite([
      {
        input: await sharp(south)
          .extract({ left: 0, top: 0, width: 256, height: 128 })
          .png()
          .toBuffer(),
        top: 128,
        left: 0,
      },
    ])
    .png()
    .toBuffer();
  await page.route("https://tiles.maps.eox.at/**", (route) => {
    const [z, y] = new URL(route.request().url()).pathname
      .split("/")
      .slice(-3)
      .map(Number);
    return route.fulfill({
      body: z === 0 ? root : y! < 2 ** (z! - 1) ? north : south,
      contentType: "image/png",
      headers: cors,
    });
  });
  const coastal = await sharp({
    create: { width: 64, height: 256, channels: 3, background: "#000000" },
  })
    .png()
    .toBuffer();
  const polish = await sharp(regional)
    .composite([{ input: coastal, top: 0, left: 0 }])
    .png()
    .toBuffer();
  await page.route(
    (url) =>
      /service\.pdok\.nl|mapy\.geoportal\.gov\.pl|wmts1\.geoportail\.lu|basemap\.nationalmap\.gov/.test(
        url.hostname,
      ),
    (route) =>
      route.fulfill({
        body: route.request().url().includes("geoportal.gov.pl")
          ? polish
          : route.request().url().includes("nationalmap.gov")
            ? usgs
            : regional,
        contentType: "image/png",
        headers: cors,
      }),
  );
};

const captureCanvas = async (page: Page) =>
  sharp(await page.locator("#viewer canvas").screenshot())
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

const coloredPixels = async (page: Page) => {
  const { data: image, info } = await captureCanvas(page);
  const counts = {
    green: 0,
    aerialGreen: 0,
    orange: 0,
    cyan: 0,
    blue: 0,
    luxembourgBlue: 0,
    uncoveredGlobePixels: 0,
    southernPixels: 0,
    backgroundCorners: 0,
  };
  for (let i = 0; i < image.length; i += 3) {
    const r = image[i]!,
      g = image[i + 1]!,
      b = image[i + 2]!;
    if (r === 41 && g === 155 && b === 53) counts.aerialGreen++;
    if (r === 34 && g === 75 && b === 205) counts.luxembourgBlue++;
    if (g > 110 && g > 1.8 * r && g > 1.8 * b) counts.green++;
    if (r > 135 && g > 50 && r > 1.3 * g && g > 1.6 * b) counts.orange++;
    if (g > 105 && b > 105 && b > r * 1.4 && g > r * 1.4) counts.cyan++;
    if (b > 130 && b > 2 * r && b > 2 * g) counts.blue++;
  }
  const radius = Math.min(info.width, info.height) * 0.28;
  for (let y = 0; y < info.height; y += 5) {
    for (let x = 0; x < info.width; x += 5) {
      if (Math.hypot(x - info.width / 2, y - info.height / 2) >= radius)
        continue;
      const i = (y * info.width + x) * 3;
      if (image[i]! + image[i + 1]! + image[i + 2]! < 25)
        counts.uncoveredGlobePixels++;
      if (
        y < info.height / 2 &&
        image[i]! > 55 &&
        image[i + 1]! < 45 &&
        image[i + 2]! > 140
      )
        counts.southernPixels++;
    }
  }
  for (const [x, y] of [
    [8, 8],
    [info.width - 9, 8],
    [8, info.height - 9],
    [info.width - 9, info.height - 9],
  ] as const) {
    const i = (y * info.width + x) * 3;
    if (image[i]! + image[i + 1]! + image[i + 2]! < 25)
      counts.backgroundCorners++;
  }
  return counts;
};

const waitForPaintedValue = async <T>(
  page: Page,
  sample: () => Promise<T>,
  matches: (value: T) => boolean,
) => {
  for (;;) {
    const previous = await paintedFrame(page);
    const value = await sample();
    if (matches(value)) return value;
    await waitForSceneFrame(page, previous, false);
  }
};

type ReadinessColors = Pick<
  Awaited<ReturnType<typeof coloredPixels>>,
  "green" | "orange" | "cyan" | "blue" | "luxembourgBlue"
>;

const observePaintedColors = async (page: Page) => {
  const eventName = "test-webgpu-canvas-pixels";
  await page.addInitScript((eventName) => {
    const events = new EventTarget();
    let latest: ReadinessColors | undefined;
    Object.defineProperty(window, "__explorerPaintedColors", {
      value: (
        minimum: Partial<ReadinessColors>,
        maximum: Partial<ReadinessColors>,
      ) => {
        const above = Object.entries(minimum) as [
          keyof ReadinessColors,
          number,
        ][];
        const below = Object.entries(maximum) as [
          keyof ReadinessColors,
          number,
        ][];
        const reached = (colors: ReadinessColors | undefined) =>
          colors !== undefined &&
          above.every(([color, count]) => colors[color] > count) &&
          below.every(([color, count]) => colors[color] <= count);
        if (reached(latest)) return true;
        return new Promise<boolean>((resolve) => {
          const listener = () => {
            if (!reached(latest)) return;
            events.removeEventListener("frame", listener);
            resolve(true);
          };
          events.addEventListener("frame", listener);
        });
      },
    });
    window.addEventListener(eventName, (event) => {
      const { data, width, height, bytesPerRow, bgra } = (
        event as CustomEvent<CanvasFramePixels>
      ).detail;
      const colors = {
        green: 0,
        orange: 0,
        cyan: 0,
        blue: 0,
        luxembourgBlue: 0,
      };
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * bytesPerRow + x * 4;
          const r = data[i + (bgra ? 2 : 0)]!;
          const g = data[i + 1]!;
          const b = data[i + (bgra ? 0 : 2)]!;
          if (r === 34 && g === 75 && b === 205) colors.luxembourgBlue++;
          if (g > 110 && g > 1.8 * r && g > 1.8 * b) colors.green++;
          if (r > 135 && g > 50 && r > 1.3 * g && g > 1.6 * b) colors.orange++;
          if (g > 105 && b > 105 && b > r * 1.4 && g > r * 1.4) colors.cyan++;
          if (b > 130 && b > 2 * r && b > 2 * g) colors.blue++;
        }
      }
      latest = colors;
      events.dispatchEvent(new Event("frame"));
    });
  }, eventName);
  await captureWebGpuFramePixels(page, [], eventName);

  return (
    minimum: Partial<ReadinessColors>,
    maximum: Partial<ReadinessColors> = {},
  ) =>
    page.waitForFunction(
      ({ minimum, maximum }) =>
        (
          window as unknown as {
            __explorerPaintedColors: (
              minimum: Partial<ReadinessColors>,
              maximum: Partial<ReadinessColors>,
            ) => boolean | Promise<boolean>;
          }
        ).__explorerPaintedColors(minimum, maximum),
      { minimum, maximum },
    );
};

const waitForPaintedColors = (
  page: Page,
  matches: (colors: Awaited<ReturnType<typeof coloredPixels>>) => boolean,
) => waitForPaintedValue(page, () => coloredPixels(page), matches);

const waitForPresentedBasemap = async (page: Page) => {
  const status = page.locator("#basemap-status:empty");
  await status.waitFor({ state: "attached" });
  return status;
};

const waitForPaintedRelief = (page: Page) =>
  waitForPaintedValue(
    page,
    async () => imageryReliefPx(await captureCanvas(page)),
    (relief) => relief > 8,
  );

const projectedCopc = async (
  [east, north]: readonly [number, number],
  z: number,
) => {
  const data = await readFile(resolve("test/fixtures/fixture.copc.laz"));
  const shift = [east - 120, north - 220, z - 50];
  const info = data.readUInt16LE(94) + 54;
  for (let axis = 0; axis < 3; axis++) {
    for (const offset of [
      155 + 8 * axis,
      179 + 16 * axis,
      187 + 16 * axis,
      info + 8 * axis,
    ]) {
      data.writeDoubleLE(data.readDoubleLE(offset) + shift[axis]!, offset);
    }
  }
  return data;
};

const routeCopc = (
  page: Page,
  url: string,
  copc: Buffer,
  dataReady?: Promise<void>,
) =>
  page.context().route(url, async (route) => {
    if (dataReady) await dataReady;
    const range = route
      .request()
      .headers()
      .range?.match(/bytes=(\d+)-(\d+)/);
    const start = range ? Number(range[1]) : 0;
    const end = range
      ? Math.min(Number(range[2]), copc.length - 1)
      : copc.length - 1;
    return route.fulfill({
      body: copc.subarray(start, end + 1),
      status: range ? 206 : 200,
      headers: {
        ...cors,
        "content-type": "application/octet-stream",
        "accept-ranges": "bytes",
        "access-control-expose-headers": "Content-Range, Accept-Ranges",
        ...(range
          ? { "content-range": `bytes ${start}-${end}/${copc.length}` }
          : {}),
      },
    });
  });

const imageryCredit = (page: Page) =>
  page.getByRole("complementary", { name: "Imagery attribution" });

const waitForBasemap = (page: Page) =>
  page
    .locator('#basemap-status[aria-busy="false"]')
    .waitFor({ state: "attached" });

const waitForDrawnPoints = (page: Page) =>
  page
    .locator("#dataset-list dt")
    .filter({ hasText: /^drawn points$/ })
    .locator("+ dd")
    .filter({ hasText: /^[1-9]/ })
    .waitFor({ state: "attached" });

const luxembourgCloud = () => projectedCopc([54750, 98250], 487);

const markerColors = [
  [235, 15, 175],
  [245, 225, 16],
  [230, 50, 25],
] as const;

const addReliefImagery = (page: Page, preset: "luxembourg" | "autzen") => {
  const isLuxembourg = preset === "luxembourg";
  const routePattern = isLuxembourg
    ? "https://wmts1.geoportail.lu/**"
    : "https://basemap.nationalmap.gov/**";
  const markerLatitudes = isLuxembourg
    ? [49.81745, 49.81814, 49.81883]
    : [44.05545, 44.05625, 44.05705];
  const background = isLuxembourg ? [41, 155, 53] : [36, 168, 179];
  const mercatorY = (latitude: number) =>
    (1 - Math.asinh(Math.tan((latitude * Math.PI) / 180)) / Math.PI) / 2;

  return page.route(routePattern, async (route) => {
    const [zoom, nationalMapY, luxembourgY] = new URL(
      route.request().url(),
    ).pathname
      .split("/")
      .slice(-3)
      .map(parseFloat);
    const y = isLuxembourg ? luxembourgY : nationalMapY;
    const pixelsPerWorld = 256 * 2 ** zoom!;
    const pixels = Buffer.alloc(256 * 256 * 3);
    const markers = markerLatitudes.map((latitude, i) => ({
      row: mercatorY(latitude) * pixelsPerWorld - y! * 256,
      radius: Math.max(
        1,
        (mercatorY(latitude - 0.000045) - mercatorY(latitude)) * pixelsPerWorld,
      ),
      color: Buffer.from(markerColors[i]!),
    }));
    pixels.fill(Buffer.from(background));
    for (const { row, radius, color } of markers) {
      const start = Math.max(0, Math.ceil(row - radius - 0.5));
      const end = Math.min(256, Math.floor(row + radius - 0.5) + 1);
      if (start < end) pixels.fill(color, start * 256 * 3, end * 256 * 3);
    }
    await route.fulfill({
      body: await sharp(pixels, {
        raw: { width: 256, height: 256, channels: 3 },
      })
        .png()
        .toBuffer(),
      contentType: "image/png",
      headers: cors,
    });
  });
};

const imageryReliefPx = ({
  data,
  info,
}: Awaited<ReturnType<typeof captureCanvas>>) => {
  // Each marker follows one parallel. A flat drape projects it to an almost
  // straight line at this scale, even with the camera tilted.
  const columns = [0.2, 0.35, 0.5, 0.65, 0.8].map((f) =>
    Math.round(info.width * f),
  );
  return Math.max(
    0,
    ...markerColors.map((color) => {
      const rows = columns.map((x) => {
        let sum = 0;
        let count = 0;
        for (let y = 5; y < info.height - 5; y++) {
          const i = (y * info.width + x) * 3;
          if (
            color.every(
              (value, channel) => Math.abs(data[i + channel]! - value) < 10,
            )
          ) {
            sum += y;
            count++;
          }
        }
        return count >= 2 ? sum / count : NaN;
      });
      if (!rows.every(Number.isFinite)) return 0;
      return Math.max(
        ...rows.map((y, i) =>
          Math.abs(y - (rows[0]! + (rows[4]! - rows[0]!) * (i / 4))),
        ),
      );
    }),
  );
};

describe("the WebGPU demo with a basemap", () => {
  it("drapes Luxembourg aerial imagery over relief while displaying the point cloud", async () => {
    const page = await browser.newPage({ viewport });
    try {
      await addMapRoutes(page);
      await addReliefImagery(page, "luxembourg");
      await routeCopc(
        page,
        HOSTED_POINT_CLOUDS[0]!.url,
        await luxembourgCloud(),
      );
      await page.goto(server.origin);
      await imageryCredit(page)
        .getByRole("link", { name: "Luxembourg aerial imagery", exact: true })
        .waitFor();
      const status = await waitForPresentedBasemap(page);
      expect(await status.textContent()).toBe("");
      await waitForDrawnPoints(page);

      await page.locator("#viewer canvas").hover();
      const beforeZoom = await paintedFrame(page);
      await page.mouse.wheel(0, 850);
      await waitForSceneFrame(page, beforeZoom, false);
      expect(await waitForPaintedRelief(page)).toBeGreaterThan(8);

      const visible = page.getByRole("checkbox", {
        name: "Visible",
        exact: true,
      });
      const pointPixels = ({
        data,
      }: Awaited<ReturnType<typeof captureCanvas>>) => {
        // These colors are absent from the solid-color basemap fixtures.
        let count = 0;
        for (let i = 0; i < data.length; i += 3)
          if (data[i]! < 100 && data[i + 1]! > 175 && data[i + 2]! > 185)
            count++;
        return count;
      };
      const withPoints = await waitForPaintedValue(
        page,
        () => captureCanvas(page),
        (image) => pointPixels(image) > 10,
      );
      expect(pointPixels(withPoints)).toBeGreaterThan(10);
      const beforeHide = await paintedFrame(page);
      await visible.uncheck();
      await waitForSceneFrame(page, beforeHide, false);
      const withoutPoints = await waitForPaintedValue(
        page,
        () => captureCanvas(page),
        (image) => pointPixels(image) === 0 && imageryReliefPx(image) > 8,
      );
      expect(pointPixels(withoutPoints)).toBe(0);
      expect(imageryReliefPx(withoutPoints)).toBeGreaterThan(8);
    } finally {
      await page.close();
    }
  });

  it("toggles terrain while keeping the basemap and point cloud in view", async () => {
    const page = await browser.newPage({ viewport });
    const pointCenter = async () => {
      const { data, info } = await captureCanvas(page);
      let x = 0;
      let y = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 3) {
        if (data[i]! >= 100 || data[i + 1]! <= 175 || data[i + 2]! <= 185)
          continue;
        const pixel = i / 3;
        x += pixel % info.width;
        y += Math.floor(pixel / info.width);
        count++;
      }
      expect(count).toBeGreaterThan(10);
      return [x / count, y / count] as const;
    };
    try {
      await addMapRoutes(page);
      await routeCopc(
        page,
        HOSTED_POINT_CLOUDS[0]!.url,
        await luxembourgCloud(),
      );
      await page.goto(server.origin);
      const credit = imageryCredit(page);
      const terrainCredit = credit.getByRole("link", {
        name: "Terrain Tiles",
        exact: true,
      });
      const terrain = page.getByRole("checkbox", {
        name: "Terrain",
        exact: true,
      });
      const basemap = page.getByRole("checkbox", {
        name: "Basemap",
        exact: true,
      });
      await terrainCredit.waitFor();
      await waitForDrawnPoints(page);
      await waitForSceneFrame(page);
      expect(await terrain.isChecked()).toBe(true);
      const before = await pointCenter();

      await terrain.uncheck();
      await terrainCredit.waitFor({ state: "detached" });
      await waitForSceneFrame(page);
      expect(await basemap.isChecked()).toBe(true);
      expect((await coloredPixels(page)).aerialGreen).toBeGreaterThan(20_000);
      const after = await pointCenter();
      expect(
        Math.hypot(after[0] - before[0], after[1] - before[1]),
      ).toBeLessThan(2);

      await terrain.check();
      await terrainCredit.waitFor();
      expect(await basemap.isChecked()).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("keeps imagery coverage during a Luxembourg pan with new responses held", async () => {
    const page = await browser.newPage({ viewport });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await addMapRoutes(page);
      await routeCopc(
        page,
        HOSTED_POINT_CLOUDS[0]!.url,
        await luxembourgCloud(),
      );
      const tile = ([r, g, b]: readonly number[]) =>
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r: r!, g: g!, b: b! },
          },
        })
          .png()
          .toBuffer();
      const [before, after] = await Promise.all([
        tile([34, 75, 205]),
        tile([220, 110, 25]),
      ]);
      const waitForColors = await observePaintedColors(page);
      let panning = false;
      await page.route("https://wmts1.geoportail.lu/**", async (route) => {
        const heldForPan = panning;
        if (heldForPan) await held;
        await route.fulfill({
          body: heldForPan ? after : before,
          contentType: "image/png",
          headers: cors,
        });
      });
      await page.goto(server.origin);
      await page
        .getByRole("checkbox", { name: "Visible", exact: true })
        .uncheck();
      await imageryCredit(page)
        .getByRole("link", { name: "Luxembourg aerial imagery", exact: true })
        .waitFor();
      await waitForColors({ luxembourgBlue: 200 });
      const requested = page.waitForRequest(
        (request) => new URL(request.url()).hostname === "wmts1.geoportail.lu",
      );
      void requested.catch(() => {});
      const bounds = (await page.locator("#viewer canvas").boundingBox())!;
      const y = bounds.y + bounds.height * 0.55;
      await page.mouse.move(bounds.x + bounds.width * 0.67, y);
      await page.mouse.down();
      panning = true;
      try {
        await page.mouse.move(bounds.x + bounds.width * 0.1, y, { steps: 8 });
        await requested;
        await page
          .locator('#basemap-status[aria-busy="true"]')
          .waitFor({ state: "attached" });
        const during = await coloredPixels(page);
        expect(during.blue).toBeGreaterThan(200);
        expect(during.uncoveredGlobePixels).toBe(0);
        expect(during.orange).toBe(0);
      } finally {
        await page.mouse.up();
      }
      release();
      await waitForColors({ orange: 200 });
    } finally {
      release();
      await page.close();
    }
  });

  it("switches from the original Luxembourg preset to Autzen and drapes imagery over streamed relief", async () => {
    const page = await browser.newPage({ viewport });
    try {
      await addMapRoutes(page);
      await addReliefImagery(page, "autzen");
      await Promise.all([
        routeCopc(page, HOSTED_POINT_CLOUDS[0]!.url, await luxembourgCloud()),
        routeCopc(
          page,
          HOSTED_POINT_CLOUDS[1]!.url,
          await projectedCopc([637291, 851210], 409),
        ),
      ]);
      await page.goto(server.origin);
      const imageryAttribution = imageryCredit(page);
      const globalProvider = imageryAttribution.getByRole("link", {
        name: "EOX IT Services GmbH",
      });
      await globalProvider.waitFor();
      expect(await globalProvider.getAttribute("href")).toBe(
        "https://maps.eox.at/",
      );
      const select = page.locator(".dataset-source-select");
      await select
        .locator("option:checked")
        .filter({ hasText: "Luxembourg city" })
        .waitFor({ state: "attached" });
      expect(
        await page.getByRole("link", { name: "WebGPU globe" }).count(),
      ).toBe(0);
      await page.locator(".governor-diagnostics > summary").click();
      await page
        .locator("#stats")
        .getByText(/^WebGPU/)
        .waitFor();
      await waitForDrawnPoints(page);
      const nearLuxembourg = ({
        green,
      }: Awaited<ReturnType<typeof coloredPixels>>) => green > 20_000;
      const initial = await waitForPaintedColors(page, nearLuxembourg);
      expect(initial.green).toBeGreaterThan(20_000);
      await page.locator("#viewer canvas").hover();
      const beforeWheel = await paintedFrame(page);
      await page.mouse.wheel(0, 10_000);
      await waitForSceneFrame(page, beforeWheel, false);
      const { backgroundCorners, blue } = await waitForPaintedColors(
        page,
        (colors) => colors.backgroundCorners === 4 && colors.blue > 50_000,
      );
      expect(backgroundCorners).toBe(4);
      expect(blue).toBeGreaterThan(50_000);
      const beforeReset = await paintedFrame(page);
      await page.getByRole("button", { name: "Reset view" }).click();
      await waitForSceneFrame(page, beforeReset, false);
      const returned = await waitForPaintedColors(page, nearLuxembourg);
      expect(returned.green).toBeGreaterThan(20_000);
      await select.selectOption("points-url:" + HOSTED_POINT_CLOUDS[1]!.url);
      await select
        .locator("option:checked")
        .filter({ hasText: "Autzen Stadium" })
        .waitFor({ state: "attached" });
      await imageryAttribution
        .getByRole("link", { name: "USGS aerial imagery", exact: true })
        .waitFor();
      await waitForPresentedBasemap(page);
      await waitForDrawnPoints(page);
      const stadium = await waitForPaintedColors(
        page,
        ({ cyan }) => cyan > 20_000,
      );
      expect(stadium.cyan).toBeGreaterThan(20_000);
      await page.locator("#viewer canvas").hover();
      const beforeReliefZoom = await paintedFrame(page);
      await page.mouse.wheel(0, 1050);
      await waitForSceneFrame(page, beforeReliefZoom, false);
      expect(await waitForPaintedRelief(page)).toBeGreaterThan(8);
    } finally {
      await page.close();
    }
  });

  it.each(["url", "data"])(
    "opens a hosted stadium link on its own imagery before point data arrives (%s)",
    async (parameter) => {
      const page = await browser.newPage({ viewport });
      const url = HOSTED_POINT_CLOUDS[1]!.url;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await addMapRoutes(page);
        await routeCopc(
          page,
          url,
          await projectedCopc([637291, 851210], 409),
          held,
        );
        const firstRegional = page.waitForRequest((request) =>
          /nationalmap\.gov|wmts1\.geoportail\.lu/.test(
            new URL(request.url()).hostname,
          ),
        );
        const value = parameter === "data" ? "points-url:" + url : url;
        await page.goto(
          server.origin + "/?" + new URLSearchParams({ [parameter]: value }),
          {
            waitUntil: "domcontentloaded",
          },
        );
        const image = await firstRegional;
        expect(new URL(image.url()).hostname).toMatch(/nationalmap\.gov$/);
        await imageryCredit(page)
          .getByRole("link", { name: "USGS aerial imagery" })
          .waitFor();
        release();
        await waitForDrawnPoints(page);
      } finally {
        release();
        await page.close();
      }
    },
  );

  it("keeps a local file usable without putting it at an invented map location", async () => {
    const page = await browser.newPage({ viewport });
    const mapRequests: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      if (
        url.startsWith(terrainDirectory) ||
        url.includes("tiles.maps.eox.at") ||
        url.includes("wmts1.geoportail.lu")
      )
        mapRequests.push(url);
    });
    try {
      await addMapRoutes(page);
      await page.goto(server.origin + "/?url=/fixtures/fixture.copc.laz");
      const status = page.locator("#basemap-status");
      await status.getByText("Local coordinates").waitFor();
      await waitForDrawnPoints(page);
      const basemap = page.getByRole("checkbox", {
        name: "Basemap",
        exact: true,
      });
      expect(await basemap.isDisabled()).toBe(true);
      await page
        .getByRole("button", { name: "Zoom to fit", exact: true })
        .click();
      await status.getByText("Local coordinates").waitFor();
      await waitForDrawnPoints(page);
      expect(mapRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("fits an unloaded local tileset from the mapped dataset view", async () => {
    const page = await browser.newPage({ viewport });
    try {
      await addMapRoutes(page);
      const copc = HOSTED_POINT_CLOUDS[0]!.url;
      await routeCopc(page, copc, await luxembourgCloud());

      const tileset = server.origin + "/local-mesh/tileset.json";
      const mesh = globeAssets().get("/globe-assets/mesh/roof.gltf")!;
      await page.route(tileset, (route) =>
        route.fulfill({
          json: {
            asset: { version: "1.1" },
            geometricError: 0,
            root: {
              transform: [
                1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 20000, -30000, 0, 1,
              ],
              boundingVolume: { sphere: [60, 0, 35, 53] },
              geometricError: 0,
              refine: "REPLACE",
              content: { uri: "roof.gltf" },
            },
          },
        }),
      );
      await page.route(server.origin + "/local-mesh/roof.gltf", (route) =>
        route.fulfill({ body: mesh, contentType: "model/gltf+json" }),
      );
      const url = new URL(server.origin);
      url.searchParams.append("data", "points-url:" + copc);
      url.searchParams.append("data", "tiles-url:" + tileset);
      await page.goto(url.href);
      await waitForDrawnPoints(page);
      const localCard = page.locator("#dataset-list > details").nth(1);
      await localCard.locator("summary small").click();
      await localCard.getByRole("button", { name: "Zoom to fit" }).click();

      await page
        .locator("#basemap-status")
        .getByText("Local coordinates")
        .waitFor();
      await waitForSceneFrame(page);
      const { data } = await captureCanvas(page);
      let roofPixels = 0;
      for (let i = 0; i < data.length; i += 3)
        if (data[i]! > 75 && data[i + 1]! > 40 && data[i + 2]! < 40)
          roofPixels++;
      expect(roofPixels).toBeGreaterThan(200);
    } finally {
      await page.close();
    }
  });

  it("draws the Amsterdam building and COPC presets over the aerial basemap", async () => {
    const page = await browser.newPage({ viewport });
    try {
      await addMapRoutes(page);
      const assets = globeAssets(
        geodeticFromDegrees(
          AMSTERDAM.longitude,
          AMSTERDAM.latitude,
          AMSTERDAM.napZeroHeight,
        ),
      );
      await page.route("https://data.3dbag.nl/**", async (route) => {
        const path = new URL(route.request().url()).pathname.split("/").at(-1);
        const body = assets.get(`/globe-assets/mesh/${path}`);
        if (!body) throw new Error("Missing building fixture " + path);
        await route.fulfill({
          body,
          contentType: "application/json",
          headers: cors,
        });
      });
      const [east, north] = AMSTERDAM.rdOrigin;
      await routeCopc(
        page,
        "**/C_25GN1.copc.laz",
        await projectedCopc([east - 140, north], 10),
      );
      await page.goto(server.origin + "/combined/index.html?place=Amsterdam");
      const cards = page.locator("#dataset-list > details");
      await cards.nth(1).locator("summary small").click();
      await imageryCredit(page)
        .getByRole("link", { name: "PDOK aerial imagery", exact: true })
        .waitFor();
      await waitForBasemap(page);
      await page.waitForFunction(() => {
        const fields = [...document.querySelectorAll("#dataset-list dt")];
        return ["drawn points", "drawn triangles"].every((name) => {
          const value = fields.find((field) => field.textContent === name)
            ?.nextElementSibling?.textContent;
          return Number(value?.replaceAll(",", "")) > 0;
        });
      });
      await waitForSceneFrame(page);
      const withBasemap = await coloredPixels(page);
      expect(withBasemap.aerialGreen).toBeGreaterThan(20_000);
      expect(withBasemap.orange).toBeGreaterThan(200);
      const beforeHide = await paintedFrame(page);
      await page
        .getByRole("checkbox", { name: "Basemap", exact: true })
        .uncheck();
      await waitForSceneFrame(page, beforeHide);
      const withoutBasemap = await coloredPixels(page);
      expect(withoutBasemap.aerialGreen).toBeLessThan(100);
      expect(withoutBasemap.orange).toBeGreaterThan(200);
    } finally {
      await page.close();
    }
  });

  it("draws the paged Polish Gaussian preset and returns from the globe view", async () => {
    const page = await browser.newPage({ viewport });
    try {
      const waitForColors = await observePaintedColors(page);
      await addMapRoutes(page);
      const assets = globeAssets(geodeticFromDegrees(18.31, 54.83, 50));
      await page.route("**/gaussian-city/**", (route) => {
        const name = new URL(route.request().url()).pathname.split("/").at(-1);
        const body = assets.get(`/globe-assets/splats/${name}`);
        if (!body) throw new Error("Missing Gaussian fixture " + name);
        return route.fulfill({
          body,
          contentType:
            name === "tileset.json"
              ? "application/json"
              : "application/octet-stream",
        });
      });
      const url = new URL("/", server.origin);
      url.searchParams.set("url", "/fixtures/fixture.copc.laz");
      await page.goto(url.href);
      await page
        .locator("#basemap-status")
        .getByText("Local coordinates")
        .waitFor();
      await page
        .locator(".dataset-source-select")
        .selectOption("tiles-url:" + GAUSSIAN_CITY.url);
      await imageryCredit(page)
        .getByRole("link", { name: "GUGiK orthophotomap", exact: true })
        .waitFor();
      await page.getByRole("link", { name: "CC BY 4.0" }).waitFor();
      const rendered = { green: 20_000, cyan: 200, blue: 5_000 };
      await waitForColors(rendered);
      await page.locator("#viewer canvas").hover();
      await page.mouse.wheel(0, 5_500);
      await waitForColors({ blue: 50_000 }, { green: 20_000, cyan: 200 });
      const { blue, uncoveredGlobePixels, southernPixels, backgroundCorners } =
        await coloredPixels(page);
      expect(blue).toBeGreaterThan(50_000);
      expect(uncoveredGlobePixels).toBe(0);
      expect(southernPixels).toBe(0);
      expect(backgroundCorners).toBe(4);
      await page.getByRole("button", { name: "Reset view" }).click();
      await waitForColors(rendered);
    } finally {
      await page.close();
    }
  });
});

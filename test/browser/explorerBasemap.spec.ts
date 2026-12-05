import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOSTED_POINT_CLOUDS } from "../../examples/vtk/scene/sceneCatalog";
import { GAUSSIAN_CITY } from "../../examples/vtk/scene/gaussian";
import { AMSTERDAM } from "../../examples/vtk/scene/places";
import { globeAssets } from "../../examples/vtk/webgpu/globeAssets";
import { geodeticFromDegrees } from "../../src/core/ellipsoid";
import { startStaticServer, type StaticServer } from "./server";

let browser: Browser;
let server: StaticServer;
const cors = { "access-control-allow-origin": "*" };
const viewport = { width: 1060, height: 740 };

beforeAll(async () => {
  server = await startStaticServer({
    "/fixtures": resolve("test/fixtures"),
    "/": resolve(process.env.TILED_VTKJS_EXPLORER_DIST ?? "examples/vtk/dist"),
  });
  browser = await chromium.launch({
    headless: true,
    args: [
      "--enable-unsafe-webgpu",
      "--enable-features=Vulkan",
      "--use-vulkan=swiftshader",
      "--use-webgpu-adapter=swiftshader",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
});

afterAll(async () => {
  await browser?.close();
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
    uncoveredGlobePixels: 0,
    southernPixels: 0,
    backgroundCorners: 0,
  };
  for (let i = 0; i < image.length; i += 3) {
    const r = image[i]!,
      g = image[i + 1]!,
      b = image[i + 2]!;
    if (r === 41 && g === 155 && b === 53) counts.aerialGreen++;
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
  const adaptiveFixture = "adaptive.copc.laz";
  const fixtures = [
    { file: "fixture.copc.laz", varyPointCount: false },
    ...(existsSync(resolve("test/fixtures", adaptiveFixture))
      ? [{ file: adaptiveFixture, varyPointCount: true }]
      : []),
  ];
  it.each(fixtures)(
    "uses completed frame cadence to adapt $file",
    async ({ file, varyPointCount }) => {
      const page = await browser.newPage({
        viewport,
        // Keep the CSS view and its point demand while reducing software
        // rasterization work for the larger fixture.
        deviceScaleFactor: varyPointCount ? 0.5 : 1,
      });
      try {
        // Let the browser suite bound the test. The number of eligible frames
        // is fixed, while a large software-rendered frame can take seconds.
        if (varyPointCount) page.setDefaultTimeout(0);
        await page.addInitScript(() => {
          const queue = GPUQueue.prototype;
          const complete = queue.onSubmittedWorkDone;
          queue.onSubmittedWorkDone = async function () {
            const gpu = complete.call(this);
            if (
              document.querySelector<HTMLInputElement>("#stationary-target")
                ?.value === "1"
            ) {
              // Hold completion across real display opportunities while the
              // strict target is active. No timing threshold depends on how
              // fast the real queue executes the fixture.
              const displayTicks = new Promise<void>((resolve) => {
                let remaining = 5;
                const tick = () => {
                  if (--remaining === 0) resolve();
                  else requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
              });
              await Promise.all([gpu, displayTicks]);
            } else {
              await gpu;
            }
          };
        });
        await addMapRoutes(page);
        await page.goto(server.origin + "/?url=/fixtures/" + file);
        await page.getByText("Local coordinates", { exact: true }).waitFor();
        await page.locator(".governor-diagnostics > summary").click();
        const field = (selector: string, label: RegExp) =>
          page.locator(selector).filter({ hasText: label }).locator("+ dd");
        const quality = field("#stats dt", /^view quality$/);
        const frames = field("#stats dt", /^eligible frame samples$/);
        const pointBudget = field("#dataset-list dt", /^point budget$/);
        const currentFps = page.locator("#frame-rate [data-role=current]");
        const target = page.getByLabel(/^Settled target/);
        const setTarget = async (value: string) => {
          await target.fill(value);
          await target.press("Tab");
        };
        const relaxedTarget = "10000";
        await setTarget(relaxedTarget);
        await waitForDrawnPoints(page);
        await frames.filter({ hasText: /^[1-9]/ }).waitFor();
        await quality.filter({ hasText: /^100%$/ }).waitFor();
        const budget = (await pointBudget.textContent())!;
        if (varyPointCount)
          expect(Number(budget.replaceAll(",", ""))).toBeGreaterThan(200_000);

        await setTarget("1");
        await quality.filter({ hasNotText: /^100%$/ }).waitFor();
        if (varyPointCount) {
          const reduced = pointBudget.filter({ hasNotText: budget });
          await reduced.waitFor({ state: "attached" });
          expect(
            Number((await reduced.textContent())?.replaceAll(",", "")),
          ).toBeLessThan(Number(budget.replaceAll(",", "")));
        }
        await waitForDrawnPoints(page);
        await currentFps.filter({ hasText: /[1-9].* fps/ }).waitFor();

        await setTarget(relaxedTarget);
        await quality.filter({ hasText: /^100%$/ }).waitFor();
        if (varyPointCount)
          await pointBudget
            .filter({ hasText: budget })
            .waitFor({ state: "attached" });
        await frames.filter({ hasText: /^[1-9]/ }).waitFor();
        await currentFps.filter({ hasText: /^0\.0 fps$/ }).waitFor();
      } finally {
        await page.close();
      }
    },
  );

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
      await waitForBasemap(page);
      expect(await page.locator("#basemap-status").textContent()).toBe("");
      await waitForDrawnPoints(page);

      await page.locator("#viewer canvas").hover();
      await page.mouse.wheel(0, 850);
      await expect
        .poll(async () => imageryReliefPx(await captureCanvas(page)))
        .toBeGreaterThan(8);

      const visible = page.getByRole("checkbox", {
        name: "Visible",
        exact: true,
      });
      const pointPixels = async () => {
        // These colors are absent from the solid-color basemap fixtures.
        const { data } = await captureCanvas(page);
        let count = 0;
        for (let i = 0; i < data.length; i += 3)
          if (data[i]! < 100 && data[i + 1]! > 175 && data[i + 2]! > 185)
            count++;
        return count;
      };
      await expect.poll(pointPixels).toBeGreaterThan(10);
      await visible.uncheck();
      await expect.poll(pointPixels).toBe(0);
      expect(imageryReliefPx(await captureCanvas(page))).toBeGreaterThan(8);
    } finally {
      await page.close();
    }
  });

  it("keeps imagery coverage during a Luxembourg pan and sharpens after release", async () => {
    const page = await browser.newPage({ viewport });
    let releaseCoarse = () => {};
    let releaseDetail = () => {};
    const coarseResponse = new Promise<void>((resolve) => {
      releaseCoarse = resolve;
    });
    const detailResponse = new Promise<void>((resolve) => {
      releaseDetail = resolve;
    });
    try {
      await addMapRoutes(page);
      await routeCopc(
        page,
        HOSTED_POINT_CLOUDS[0]!.url,
        await luxembourgCloud(),
      );
      const colorTile = (r: number, g: number, b: number) =>
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r, g, b },
          },
        })
          .png()
          .toBuffer();
      const [initial, coarse, detail] = await Promise.all([
        colorTile(34, 75, 205),
        colorTile(41, 155, 53),
        colorTile(220, 110, 25),
      ]);
      let panStarted = false;
      let panReleased = false;
      const tileZoom = (url: string) =>
        Number(new URL(url).pathname.split("/").at(-3));
      const isAerialTile = (url: string) =>
        new URL(url).hostname === "wmts1.geoportail.lu";
      await page.route("https://wmts1.geoportail.lu/**", async (route) => {
        const zoom = tileZoom(route.request().url());
        if (panStarted && zoom < 19) await coarseResponse;
        if (panReleased && zoom === 19) await detailResponse;
        await route.fulfill({
          body: !panStarted ? initial : zoom < 19 ? coarse : detail,
          contentType: "image/png",
          headers: cors,
        });
      });
      await page.goto(server.origin);
      await page
        .getByRole("checkbox", { name: "Visible", exact: true })
        .uncheck();
      await waitForBasemap(page);
      expect((await coloredPixels(page)).blue).toBeGreaterThan(200);
      panStarted = true;
      const coarseRequested = page.waitForRequest(
        (request) =>
          isAerialTile(request.url()) && tileZoom(request.url()) < 19,
      );
      const canvas = page.locator("#viewer canvas");
      const bounds = (await canvas.boundingBox())!;
      const x = bounds.x + bounds.width * 0.67;
      const y = bounds.y + bounds.height * 0.55;
      await page.mouse.move(x, y);
      await page.mouse.down();
      const fineRequested = page.waitForRequest(
        (request) =>
          isAerialTile(request.url()) &&
          tileZoom(request.url()) === 19 &&
          panReleased,
      );
      try {
        await page.mouse.move(bounds.x + bounds.width * 0.1, y, { steps: 8 });
        await coarseRequested;
        await page
          .locator('#basemap-status[aria-busy="true"]')
          .waitFor({ state: "attached" });
        releaseCoarse();
        await waitForBasemap(page);
        const during = await coloredPixels(page);
        expect(during.aerialGreen).toBeGreaterThan(200);
        expect(during.uncoveredGlobePixels).toBe(0);
        expect(during.orange).toBe(0);
      } finally {
        panReleased = true;
        await page.mouse.up();
      }
      await fineRequested;
      await page
        .locator('#basemap-status[aria-busy="true"]')
        .waitFor({ state: "attached" });
      releaseDetail();
      await waitForBasemap(page);
      expect((await coloredPixels(page)).orange).toBeGreaterThan(200);
    } finally {
      releaseCoarse();
      releaseDetail();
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
      await expect
        .poll(() => select.locator("option:checked").textContent())
        .toContain("Luxembourg city");
      expect(
        await page.getByRole("link", { name: "WebGPU globe" }).count(),
      ).toBe(0);
      await page.locator(".governor-diagnostics > summary").click();
      await page
        .locator("#stats")
        .getByText(/^WebGPU/)
        .waitFor();
      await waitForDrawnPoints(page);
      await expect
        .poll(async () => (await coloredPixels(page)).green)
        .toBeGreaterThan(20_000);
      await page.locator("#viewer canvas").hover();
      await page.mouse.wheel(0, 10_000);
      await expect
        .poll(async () => {
          const { backgroundCorners, blue } = await coloredPixels(page);
          return backgroundCorners === 4 && blue > 50_000;
        })
        .toBe(true);
      await page.getByRole("button", { name: "Reset view" }).click();
      await expect
        .poll(async () => (await coloredPixels(page)).green)
        .toBeGreaterThan(20_000);
      await select.selectOption("points-url:" + HOSTED_POINT_CLOUDS[1]!.url);
      await expect
        .poll(() => select.locator("option:checked").textContent())
        .toContain("Autzen Stadium");
      await imageryAttribution
        .getByRole("link", { name: "USGS aerial imagery", exact: true })
        .waitFor();
      await waitForBasemap(page);
      await waitForDrawnPoints(page);
      await expect
        .poll(async () => (await coloredPixels(page)).cyan)
        .toBeGreaterThan(20_000);
      await page.locator("#viewer canvas").hover();
      await page.mouse.wheel(0, 1050);
      await expect
        .poll(async () => imageryReliefPx(await captureCanvas(page)))
        .toBeGreaterThan(8);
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
      await expect
        .poll(async () => {
          const { data } = await captureCanvas(page);
          let roofPixels = 0;
          for (let i = 0; i < data.length; i += 3) {
            if (data[i]! > 75 && data[i + 1]! > 40 && data[i + 2]! < 40)
              roofPixels++;
          }
          return roofPixels;
        })
        .toBeGreaterThan(200);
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
      await expect
        .poll(async () => {
          const { aerialGreen, orange } = await coloredPixels(page);
          return aerialGreen > 20_000 && orange > 200;
        })
        .toBe(true);
      await page
        .getByRole("checkbox", { name: "Basemap", exact: true })
        .uncheck();
      await expect
        .poll(async () => {
          const { aerialGreen, orange } = await coloredPixels(page);
          return aerialGreen < 100 && orange > 200;
        })
        .toBe(true);
    } finally {
      await page.close();
    }
  });

  it.each(["cpu", "gpu"])(
    "draws the Polish Gaussian preset with %s depth sorting and returns from the globe view",
    async (sort) => {
      const page = await browser.newPage({ viewport });
      try {
        await addMapRoutes(page);
        const assets = globeAssets(geodeticFromDegrees(18.31, 54.83, 50));
        await page.route("**/gaussian-city/**", (route) => {
          const name = new URL(route.request().url()).pathname
            .split("/")
            .at(-1);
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
        if (sort === "gpu")
          await page.route("**/assets/gaussianSort.worker-*.js", (route) =>
            route.abort(),
          );
        const url = new URL("/", server.origin);
        url.searchParams.set("url", "/fixtures/fixture.copc.laz");
        if (sort === "gpu") url.searchParams.set("depthSort", "gpu");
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
        await waitForBasemap(page);
        await page.getByRole("link", { name: "CC BY 4.0" }).waitFor();
        const rendered = async () => {
          const { green, cyan, blue } = await coloredPixels(page);
          return green > 20_000 && cyan > 200 && blue > 5_000;
        };
        await expect.poll(rendered).toBe(true);
        await page.locator("#viewer canvas").hover();
        await page.mouse.wheel(0, 5_500);
        await expect
          .poll(async () => {
            const {
              blue,
              uncoveredGlobePixels,
              southernPixels,
              backgroundCorners,
            } = await coloredPixels(page);
            return (
              blue > 50_000 &&
              uncoveredGlobePixels === 0 &&
              southernPixels === 0 &&
              backgroundCorners === 4
            );
          })
          .toBe(true);
        await page.getByRole("button", { name: "Reset view" }).click();
        await expect.poll(rendered).toBe(true);
      } finally {
        await page.close();
      }
    },
  );
});

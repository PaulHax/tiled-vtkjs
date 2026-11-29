import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    "/": resolve("examples/vtk/dist"),
    "/fixtures": resolve("test/fixtures"),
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

const addMapRoutes = async (page: Page) => {
  const tile = (r: number, g: number, b: number) =>
    sharp({
      create: { width: 256, height: 256, channels: 3, background: { r, g, b } },
    })
      .png()
      .toBuffer();
  const [north, south, regional] = await Promise.all([
    tile(35, 63, 186),
    tile(65, 28, 181),
    tile(41, 155, 53),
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
    (url) => /service\.pdok\.nl|mapy\.geoportal\.gov\.pl/.test(url.hostname),
    (route) =>
      route.fulfill({
        body: route.request().url().includes("geoportal.gov.pl")
          ? polish
          : regional,
        contentType: "image/png",
        headers: cors,
      }),
  );
};

const coloredPixels = async (page: Page) => {
  const { data: image, info } = await sharp(
    await page.locator("#viewer canvas").screenshot(),
  )
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const counts = {
    green: 0,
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

const amsterdamCopc = async () => {
  const data = await readFile(resolve("test/fixtures/fixture.copc.laz"));
  const [east, north] = AMSTERDAM.rdOrigin;
  const shift = [east - 260, north - 220, -40];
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

describe("georeferenced datasets in the explorer", () => {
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
      const copc = await amsterdamCopc();
      await page.context().route("**/C_25GN1.copc.laz", (route) => {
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
      await page.goto(server.origin + "/?url=/fixtures/fixture.copc.laz");
      await page
        .getByRole("navigation", { name: "Map scenes" })
        .getByRole("link", { name: "Amsterdam" })
        .click();
      const cards = page.locator("#dataset-list > details");
      await expect.poll(() => cards.count()).toBe(2);
      await cards.nth(1).locator("summary small").click();
      const points = cards
        .nth(1)
        .locator("dt")
        .filter({ hasText: /^drawn points$/ });
      await expect
        .poll(() => points.locator("+ dd").textContent())
        .toMatch(/^[1-9]/);
      await expect
        .poll(async () => {
          const { green, orange } = await coloredPixels(page);
          return green > 20_000 && orange > 200;
        })
        .toBe(true);
      await page
        .getByRole("checkbox", { name: "Basemap", exact: true })
        .uncheck();
      await expect
        .poll(async () => {
          const { green, orange } = await coloredPixels(page);
          return green < 100 && orange > 200;
        })
        .toBe(true);
    } finally {
      await page.close();
    }
  });

  it("draws the Polish Gaussian preset over aerial imagery and returns from the globe view", async () => {
    const page = await browser.newPage({ viewport });
    try {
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
      await page.goto(server.origin + "/?basemap=jastrzebia-gora");
      await page.getByRole("link", { name: "CC BY 4.0" }).waitFor();
      const rendered = async () => {
        const { green, cyan, blue } = await coloredPixels(page);
        return green > 20_000 && cyan > 200 && blue > 5_000;
      };
      await expect.poll(rendered).toBe(true);
      await page.getByRole("button", { name: "Globe overview" }).click();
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
  });
});

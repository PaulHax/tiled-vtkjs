import { readFile } from "node:fs/promises";
import { join } from "node:path";
import createSpzModule from "@adobe/spz";
import { chromium, type Browser, type Page } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  globeCamera,
  nadirCamera,
  precisionEdge,
  precisionScene,
  sceneFrame,
  VIEWPORT,
} from "../../examples/vtk/webgpu/scenarios";
import {
  geodeticFromDegrees,
  WGS84_A,
  WGS84_B,
} from "../../src/core/ellipsoid";
import {
  lookAt,
  projectToCssPx,
  rayThroughCssPixel,
  type SceneCamera,
} from "../../src/core/sceneCamera";
import {
  createSceneFrame,
  geodeticToScene,
  sceneDirectionToEcef,
  sceneToEcef,
} from "../../src/core/sceneFrame";
import {
  mercatorYToLatitude,
  tileContaining,
  tileRectangle,
  type TileId,
} from "../../src/core/webMercator";
import { gaussianGlb } from "../fixtures/gaussianGlb";
import { spzGlb } from "../fixtures/spzGlb";
import { EXAMPLE_DIST, FIXTURES } from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";

/**
 * SwiftShader WebGPU. Canvas presentation needs the Vulkan backend; without it
 * the device is lost on the first submit.
 */
const WEBGPU_ARGS = [
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--enable-unsafe-swiftshader",
  "--use-angle=swiftshader",
];

let browser: Browser;
let closeBrowser: (() => Promise<void>) | undefined;
let server: StaticServer;
const requireHardware = process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1";

beforeAll(async () => {
  server = await startStaticServer({
    "/fixtures": FIXTURES,
    "/": EXAMPLE_DIST,
  });
  if (requireHardware) {
    const { launchHeadlessGpu } =
      await import("../reference-viewers/headless-gpu.mjs");
    const launched = await launchHeadlessGpu(chromium);
    browser = launched.browser;
    closeBrowser = launched.close;
    const probe = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      await probe.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=source-over`,
      );
      await settled(probe);
      const adapter = await probe.evaluate(
        () => JSON.parse(document.body.dataset.report ?? "{}").adapter,
      );
      if (
        !adapter?.vendor ||
        !adapter?.architecture ||
        /swiftshader|llvmpipe|software/i.test(JSON.stringify(adapter))
      ) {
        throw new Error(
          `Hardware WebGPU adapter required, got ${JSON.stringify(adapter)}`,
        );
      }
    } finally {
      await probe.close();
    }
  } else {
    browser = await chromium.launch({ args: WEBGPU_ARGS });
    closeBrowser = () => browser.close();
  }
});

afterAll(async () => {
  try {
    await closeBrowser?.();
  } finally {
    await server?.close();
  }
});

type Pixels = { data: Buffer; width: number; height: number };

const settled = async (page: Page, previous?: string) => {
  await page.waitForFunction(
    (prev) =>
      document.body.dataset.error ||
      (document.body.dataset.frame &&
        document.body.dataset.animating !== "true" &&
        document.body.dataset.frame !== prev &&
        document.body.dataset.hash === window.location.hash),
    previous,
    // Bounds a hang; SwiftShader's first pipeline compile is slow.
    { timeout: 300_000 },
  );
  const error = await page.evaluate(() => document.body.dataset.error);
  if (error) throw new Error(error);
  return (await page.evaluate(() => document.body.dataset.frame))!;
};

const pixels = async (page: Page): Promise<Pixels> => {
  const png = await page.locator("#viewer canvas").screenshot();
  const { data, info } = await sharp(png)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

const rgb = ({ data, width }: Pixels, x: number, y: number) => {
  const o = (Math.round(y) * width + Math.round(x)) * 3;
  return [data[o]!, data[o + 1]!, data[o + 2]!] as const;
};

type Rgb = readonly [number, number, number];
const isBlue = ([r, , b]: Rgb) => b > 128 && r < 100;
const isBackground = ([r, g, b]: Rgb) => r + g + b < 30;

const presidioTilePng = (top: Rgb, bottom: Rgb = top) => {
  const size = 256;
  const contents = Buffer.alloc(size * size * 3);
  contents.fill(Buffer.from(top), 0, contents.length / 2);
  contents.fill(Buffer.from(bottom), contents.length / 2);
  return sharp(contents, {
    raw: { width: size, height: size, channels: 3 },
  })
    .png()
    .toBuffer();
};
const presidioTileFromUrl = (url: string): TileId => {
  const [z, x, y] = new URL(url).pathname
    .replace(/\.[^.]+$/, "")
    .split("/")
    .slice(-3)
    .map(Number) as [number, number, number];
  return { z, x, y };
};
const sameTile = (wanted: TileId, actual: TileId) =>
  actual.z === wanted.z && actual.x === wanted.x && actual.y === wanted.y;

const open = async (query: string) => {
  const page = await browser.newPage({
    viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
  });
  await page.goto(`${server.origin}/webgpu/fixtures.html?${query}`);
  return page;
};

/** Column where the left color gives way to blue on the middle row. */
const measuredEdge = (image: Pixels) => {
  const row = Math.floor(image.height / 2);
  for (let x = 0; x < image.width; x += 1) {
    if (isBlue(rgb(image, x, row))) return x;
  }
  return -1;
};

/** The first pixel column whose center lies east of the f64 edge. */
const expectedEdge = (zoom: number, offset: number) => {
  const { patch, camera } = precisionScene(zoom, offset);
  const [a, b] = precisionEdge(patch).map((p) => projectToCssPx(camera, p)!);
  const t = (VIEWPORT[1] / 2 + 0.5 - a![1]) / (b![1] - a![1]);
  return Math.ceil(a![0] + t * (b![0] - a![0]) - 0.5);
};

const OFFSETS = [-0.003, -0.0021, -0.0012, -0.0003, 0.0006, 0.0015, 0.0024];

describe("WebGPU scene precision 1 cm above ground, 2,000 km from the origin", () => {
  it.each([
    ["a z19 surface patch", "z=19", 19],
    ["a z17 surface patch", "z=17", 17],
    ["stock vtk.js geometry", "z=19&stock=1", 19],
  ] as const)(
    "puts the edge of %s where f64 math does",
    async (_, query, zoom) => {
      const page = await open(`scenario=precision&${query}#offset=0`);
      try {
        let frame = await settled(page);
        for (const offset of OFFSETS) {
          await page.evaluate((o) => {
            window.location.hash = `offset=${o}`;
          }, offset);
          frame = await settled(page, frame);
          const measured = measuredEdge(await pixels(page));
          expect(
            Math.abs(measured - expectedEdge(zoom, offset)),
          ).toBeLessThanOrEqual(1);
        }
      } finally {
        await page.close();
      }
    },
  );
});

describe("WebGPU calibrated camera", () => {
  it("renders and picks an off-center marker inside the image viewport", async () => {
    const page = await open("scenario=calibrated");
    try {
      await settled(page);
      const image = await pixels(page);
      // Native pixel (500, 88) scaled to the 480 x 320 viewport at (80, 80).
      expect(isBlue(rgb(image, 330, 124))).toBe(true);
      expect(isBlue(rgb(image, 350, 124))).toBe(false);
      expect(isBlue(rgb(image, 330, 136))).toBe(false);
      expect(isBackground(rgb(image, 330, 90))).toBe(false);
      expect(isBackground(rgb(image, 330, 70))).toBe(true);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 330, y: 124 } });
      expect(await page.locator("#hit").textContent()).toBe("Picked marker");
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 350, y: 124 } });
      expect(await page.locator("#hit").textContent()).toBe("No marker");
    } finally {
      await page.close();
    }
  });

  it("switches a streamed terrain view between free and calibrated cameras", async () => {
    const page = await open(
      "scenario=terrain&dem=ridge&markerHeight=60&navigation=1",
    );
    try {
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      const canvas = page.locator("#viewer canvas");
      expect(isBlue(rgb(await pixels(page), 320, 240))).toBe(true);

      await page.getByRole("button", { name: "Use calibrated camera" }).click();
      await page.getByText("Calibrated camera", { exact: true }).waitFor();
      const calibrated = await pixels(page);
      expect(isBlue(rgb(calibrated, 230, 190))).toBe(true);
      expect(isBackground(rgb(calibrated, 230, 70))).toBe(true);
      expect(isBackground(rgb(calibrated, 230, 90))).toBe(false);
      await canvas.click({ position: { x: 230, y: 190 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground 50.00 m");
      await canvas.click({ position: { x: 230, y: 70 } });
      expect(await page.locator("#hit").textContent()).toBe("No ground");

      await page
        .getByRole("button", { name: "Resume free navigation" })
        .click();
      await page.getByText("Free navigation", { exact: true }).waitFor();
      expect(isBlue(rgb(await pixels(page), 320, 240))).toBe(true);
      await canvas.click({ position: { x: 320, y: 240 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground 50.00 m");
      await page.mouse.wheel(0, -250);
      await page.waitForFunction(
        () =>
          !document
            .querySelector("#navigation-status")
            ?.textContent?.includes("Altitude 100.000 m"),
      );
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU source-over composition", () => {
  it("composites a translucent mesh crossing splats in actor order and preserves opaque depth", async () => {
    const page = await open("scenario=source-over&crossing=1");
    try {
      const samples = [
        [168, 211],
        [293, 211],
        [293, 169],
      ] as const;
      const expectComposition = async (splatOverMesh: boolean) => {
        const image = await pixels(page);
        for (const [[x, y], index] of samples.map(
          (point, i) => [point, i] as const,
        )) {
          const expected =
            index === 2
              ? [128, 128, 0]
              : splatOverMesh
                ? [64, 0, 128]
                : [128, 0, 64];
          const actual = rgb(image, x, y);
          for (const [channel, value] of expected.entries())
            expect(
              Math.abs(actual[channel]! - value),
              `pixel ${x},${y}: ${actual}`,
            ).toBeLessThanOrEqual(8);
        }
      };
      await expectComposition(true);
      await page.evaluate(() => {
        window.location.hash = "meshLast=1";
      });
      await settled(page);
      await expectComposition(false);
    } finally {
      await page.close();
    }
  });

  it("blends translucent splats while keeping the opaque depth test", async () => {
    const page = await open("scenario=source-over");
    try {
      const image = await pixels(page);
      const [r, g, b] = rgb(image, 168, 190);
      expect(r).toBeLessThan(10);
      expect(g).toBeLessThan(10);
      expect(b).toBeGreaterThan(110);
      expect(b).toBeLessThan(145);
      expect(rgb(image, 293, 190)).toEqual([0, 255, 0]);
      expect(isBackground(rgb(image, 230, 70))).toBe(true);
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU streamed meshes", () => {
  it.each([
    { bound: "sphere", mask: false },
    { bound: "region", mask: false },
    { bound: "region", mask: true },
  ])(
    "renders and picks an ECEF tileset with $bound bounds and mask=$mask",
    async ({ bound, mask }) => {
      const page = await browser.newPage({
        viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
      });
      const { east, north, up, originEcef, origin } = sceneFrame();
      const transform = [...east, 0, ...north, 0, ...up, 0, ...originEcef, 1];
      const boundingVolume =
        bound === "sphere"
          ? { sphere: [0, 0, 15, 9] }
          : {
              region: [
                origin.longitude - 2e-6,
                origin.latitude - 2e-6,
                origin.longitude + 2e-6,
                origin.latitude + 2e-6,
                13,
                17,
              ],
            };
      const vertices = Float32Array.of(
        -5,
        15,
        -5,
        5,
        15,
        -5,
        5,
        15,
        5,
        -5,
        15,
        -5,
        5,
        15,
        5,
        -5,
        15,
        5,
      );
      const coordinates = Float32Array.of(0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1);
      const buffer = Buffer.concat([
        Buffer.from(vertices.buffer),
        ...(mask ? [Buffer.from(coordinates.buffer)] : []),
      ]);
      const content = {
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [
          {
            primitives: [
              {
                attributes: mask
                  ? { POSITION: 0, TEXCOORD_0: 1 }
                  : { POSITION: 0 },
                material: 0,
              },
            ],
          },
        ],
        materials: [
          {
            doubleSided: true,
            extensions: { KHR_materials_unlit: {} },
            pbrMetallicRoughness: {
              baseColorFactor: [1, 0.02, 0.71, 1],
              ...(mask ? { baseColorTexture: { index: 0 } } : {}),
            },
            ...(mask ? { alphaMode: "MASK", alphaCutoff: 0.5 } : {}),
          },
        ],
        extensionsUsed: ["KHR_materials_unlit"],
        ...(mask
          ? {
              textures: [{ source: 0, sampler: 0 }],
              samplers: [
                {
                  magFilter: 9728,
                  minFilter: 9728,
                  wrapS: 33071,
                  wrapT: 33071,
                },
              ],
              images: [{ uri: "mask.png" }],
            }
          : {}),
        buffers: [
          {
            uri: `data:application/octet-stream;base64,${buffer.toString("base64")}`,
            byteLength: buffer.byteLength,
          },
        ],
        bufferViews: [
          { buffer: 0, byteLength: vertices.byteLength },
          ...(mask
            ? [
                {
                  buffer: 0,
                  byteOffset: vertices.byteLength,
                  byteLength: coordinates.byteLength,
                },
              ]
            : []),
        ],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: 6,
            type: "VEC3",
            min: [-5, 15, -5],
            max: [5, 15, 5],
          },
          ...(mask
            ? [{ bufferView: 1, componentType: 5126, count: 6, type: "VEC2" }]
            : []),
        ],
      };
      try {
        if (mask) {
          const texels = Buffer.from([
            255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 255, 255, 255,
            255, 0,
          ]);
          const image = await sharp(texels, {
            raw: { width: 2, height: 2, channels: 4 },
          })
            .png()
            .toBuffer();
          await page.route("**/mesh-fixture/mask.png", (route) =>
            route.fulfill({ body: image, contentType: "image/png" }),
          );
        }

        await page.route("**/mesh-fixture/tileset.json", (route) =>
          route.fulfill({
            json: {
              asset: { version: "1.1" },
              geometricError: 0,
              root: {
                boundingVolume,
                transform,
                refine: "REPLACE",
                geometricError: 0,
                content: { uri: "model.gltf" },
              },
            },
          }),
        );
        await page.route("**/mesh-fixture/model.gltf", (route) =>
          route.fulfill({ json: content }),
        );
        await page.goto(`${server.origin}/webgpu/fixtures.html?scenario=mesh`);
        const ready = page.getByText("Mesh ready (1 tile)", { exact: true });
        const error = page.getByRole("alert");
        await ready.or(error).first().waitFor();
        if (await error.isVisible())
          throw new Error((await error.textContent()) ?? "Mesh failed");
        const image = await pixels(page);
        const hitX = mask ? 150 : 230;
        const [r, g, b] = rgb(image, hitX, 190);
        expect(r).toBeGreaterThan(200);
        expect(g).toBeLessThan(60);
        expect(b).toBeGreaterThan(140);
        expect(isBackground(rgb(image, 230, 70))).toBe(true);
        const canvas = page.locator("#viewer canvas");
        await canvas.click({ position: { x: hitX, y: 190 } });
        expect(await page.locator("#hit").textContent()).toBe("Mesh 15.00 m");
        if (mask) {
          expect(rgb(image, 315, 190)).not.toEqual(rgb(image, hitX, 190));
          await canvas.click({ position: { x: 315, y: 190 } });
          expect(await page.locator("#hit").textContent()).toBe("Ground");
        }
        await canvas.click({ position: { x: 230, y: 70 } });
        expect(await page.locator("#hit").textContent()).toBe("No surface");
      } finally {
        await page.close();
      }
    },
  );

  it("keeps the distant implicit mesh parent until its four children render", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const samples = JSON.parse(
      await readFile(
        join(FIXTURES, "tiles3d-implicit", "quadrants.json"),
        "utf8",
      ),
    ) as {
      quadrants: {
        sampleWgs84: { longitude: number; latitude: number };
        sampleHeight: number;
        expectedRgb: Rgb;
      }[];
    };
    const frame = sceneFrame();
    const site = geodeticFromDegrees(-67.5, -21, 0);
    const nadir = nadirCamera(frame, site, 6000000);
    const camera = lookAt(nadir.eye, geodeticToScene(frame, site), nadir.up, {
      viewportCssPx: VIEWPORT,
      calibration: {
        viewportCssPx: [80, 80, 480, 320],
        imageSizePx: [960, 640],
        fx: 1000,
        fy: 660,
        cx: 300,
        cy: 220,
      },
    });
    const positions = samples.quadrants.map(({ sampleWgs84, sampleHeight }) =>
      projectToCssPx(
        camera,
        geodeticToScene(
          frame,
          geodeticFromDegrees(
            sampleWgs84.longitude,
            sampleWgs84.latitude,
            sampleHeight,
          ),
        ),
      )!,
    );
    let releaseChildren!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });
    try {
      await page.route("**/tiles3d-implicit/content/1/**", async (route) => {
        await childGate;
        await route.continue();
      });
      const query = new URLSearchParams({
        scenario: "mesh",
        meshEndpoint: "/fixtures/tiles3d-implicit",
        meshLon: "-67.5",
        meshLat: "-21",
        meshAltitude: "6000000",
        meshSse: "0.1",
        meshFootprint: "-88,-39,-47,-2",
      });
      await page.goto(`${server.origin}/webgpu/fixtures.html?${query}`);
      const error = page.getByRole("alert");
      const parent = page.getByText("Mesh ready (1 tile)", { exact: true });
      await parent.or(error).first().waitFor();
      if (await error.isVisible())
        throw new Error((await error.textContent()) ?? "Mesh failed");
      const before = await pixels(page);
      for (const [x, y] of positions)
        expect(rgb(before, x, y)).toEqual([210, 210, 210]);
      releaseChildren();

      const children = page.getByText("Mesh ready (4 tiles)", { exact: true });
      await children.or(error).first().waitFor();
      if (await error.isVisible())
        throw new Error(
          (await error.textContent()) ?? "Mesh refinement failed",
        );
      const after = await pixels(page);
      positions.forEach(([x, y], i) => {
        const color = rgb(after, x, y);
        samples.quadrants[i]!.expectedRgb.forEach((channel, channelIndex) => {
          expect(Math.abs(color[channelIndex]! - channel)).toBeLessThan(20);
        });
      });
      const [x, y] = positions[0]!;
      await page.locator("#viewer canvas").click({ position: { x, y } });
      const label = await page.locator("#hit").textContent();
      const height = Number(label?.match(/^Mesh (-?[0-9.]+) m$/)?.[1]);
      // The fixture's long triangle chords pass below the reference ellipsoid.
      expect(height).toBeCloseTo(-2833, -1);
    } finally {
      releaseChildren();
      await page.close();
    }
  });
});

const routePct1 = async (page: Page) => {
  const pointCount = 25;
  const origin = [6378137, -2000000, 1000000];
  const points = Buffer.alloc(40 + pointCount * 15);
  points.write("PCT1", 0, "ascii");
  points.writeUInt32LE(pointCount, 4);
  points.writeUInt32LE(1, 8);
  origin.forEach((value, i) => points.writeDoubleLE(value, 16 + i * 8));
  for (let i = 0; i < pointCount; i += 1) {
    points.writeFloatLE(((i % 5) - 2) * 10, 40 + i * 12);
    points.writeFloatLE((Math.floor(i / 5) - 2) * 10, 44 + i * 12);
    const colors = 40 + pointCount * 12 + 3 * i;
    points[colors] = 235;
    points[colors + 1] = 0;
    points[colors + 2] = 145;
  }
  await page.route("**/point-fixture/hierarchy/0-0-0-0.json", (route) =>
    route.fulfill({
      json: {
        nodes: {
          "0-0-0-0": {
            pointCount,
            spacing: 10,
            page: null,
            children: [],
            bounds: {
              min: [origin[0]! - 20, origin[1]! - 20, origin[2]],
              max: [origin[0]! + 20, origin[1]! + 20, origin[2]],
            },
          },
        },
      },
    }),
  );
  await page.route("**/point-fixture/tile/0-0-0-0.bin", (route) =>
    route.fulfill({
      body: points,
      contentType: "application/octet-stream",
    }),
  );
};

describe("WebGPU streamed points", () => {
  it("draws and picks a reflected PCT1 cloud in a calibrated image viewport", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      await routePct1(page);
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=points&format=pct1`,
      );
      const ready = page.getByText("25 points", { exact: true });
      const error = page.getByRole("alert");
      await ready.or(error).first().waitFor();
      if (await error.isVisible())
        throw new Error((await error.textContent()) ?? "Point load failed");
      const image = await pixels(page);
      for (const x of [227, 230, 233]) {
        const [r, g, b] = rgb(image, x, 190);
        expect(r).toBeGreaterThan(160);
        expect(g).toBeLessThan(50);
        expect(b).toBeGreaterThan(100);
      }
      const canvas = page.locator("#viewer canvas");
      await canvas.click({ position: { x: 230, y: 190 } });
      expect(await page.locator("#hit").textContent()).toBe("Point 15.00 m");
      expect(isBackground(rgb(image, 230, 70))).toBe(true);
      await canvas.click({ position: { x: 230, y: 70 } });
      expect(await page.locator("#hit").textContent()).toBe("No surface");
    } finally {
      await page.close();
    }
  });

  it("draws and picks multi-page COPC loaded by a worker over HTTP ranges", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      let usedRange = false;
      page.on("response", (response) => {
        if (
          response.url().endsWith("/fixtures/multipage.copc.laz") &&
          response.status() === 206
        )
          usedRange = true;
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=points&format=copc`,
      );
      const ready = page.getByText(/^(2[5-9][0-9]{2}|3000) points$/);
      const error = page.getByRole("alert");
      await ready.or(error).first().waitFor();
      if (await error.isVisible())
        throw new Error((await error.textContent()) ?? "Point load failed");
      expect(usedRange).toBe(true);
      const image = await pixels(page);
      const colors = new Set<string>();
      for (let y = 141; y < 241; y += 4) {
        for (let x = 180; x < 280; x += 4) {
          colors.add(rgb(image, x, y).join(","));
        }
      }
      expect(colors.size).toBeGreaterThan(30);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 230, y: 190 } });
      const label = await page.locator("#hit").textContent();
      const height = Number(label?.match(/^Point ([0-9.]+) m$/)?.[1]);
      expect(height).toBeGreaterThan(17);
      expect(height).toBeLessThan(21);
    } finally {
      await page.close();
    }
  });
});

const routeSplats = async (
  page: Page,
  format: "GLB" | "SPZ",
  positions: Float32Array,
) => {
  const { east, north, up, originEcef } = sceneFrame();
  const color = [230, 16, 110].map(
    (channel) => (channel / 255 - 0.5) / 0.2820947918,
  );
  const count = positions.length / 3;
  const colors = Float32Array.from(positions, (_, i) => color[i % 3]!);
  const rotations = Float32Array.from({ length: count * 4 }, (_, i) =>
    i % 4 === 3 ? 1 : 0,
  );
  const sigma = 0.24;
  let content: ArrayBuffer;
  if (format === "SPZ") {
    const spz = await createSpzModule();
    const compressedBytes = spz.saveSpzToBuffer(
      {
        numPoints: count,
        shDegree: 0,
        antialiased: false,
        extensions: [],
        positions,
        scales: new Float32Array(count * 3).fill(Math.log(sigma)),
        rotations,
        alphas: new Float32Array(count).fill(Math.log(0.85 / 0.15)),
        colors,
        sh: new Float32Array(0),
      },
      {
        version: 3,
        from: spz.CoordinateSystem.UNSPECIFIED,
        sh1Bits: 8,
        shRestBits: 8,
      },
    );
    content = await spzGlb({
      compressedBytes,
      mutate(document) {
        document.accessors[0].count = count;
      },
    });
  } else {
    content = gaussianGlb({
      mutate(json, arrays) {
        for (const accessor of json.accessors) accessor.count = count;
        arrays.set("POSITION", positions);
        arrays.set("KHR_gaussian_splatting:ROTATION", rotations);
        arrays.set(
          "KHR_gaussian_splatting:SCALE",
          new Float32Array(count * 3).fill(sigma),
        );
        arrays.set(
          "KHR_gaussian_splatting:OPACITY",
          new Float32Array(count).fill(0.85),
        );
        arrays.set("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0", colors);
        let byteOffset = 0;
        for (const [index, array] of [...arrays.values()].entries()) {
          const view = json.bufferViews[index]!;
          view.byteOffset = byteOffset;
          view.byteLength = array.byteLength;
          byteOffset += array.byteLength;
        }
        json.buffers[0]!.byteLength = byteOffset;
      },
    });
  }
  await page.route("**/splat-fixture/tileset.json", (route) =>
    route.fulfill({
      json: {
        asset: { version: "1.1" },
        geometricError: 0,
        root: {
          geometricError: 0,
          refine: "REPLACE",
          boundingVolume: { sphere: [0, 0, 7, 15] },
          content: { uri: "model.glb" },
          transform: [...east, 0, ...north, 0, ...up, 0, ...originEcef, 1],
        },
      },
    }),
  );
  await page.route("**/splat-fixture/model.glb", (route) =>
    route.fulfill({
      body: Buffer.from(content),
      contentType: "model/gltf-binary",
    }),
  );
};

describe("WebGPU streamed splats", () => {
  it.each(["cpu", "gpu", "cpu fallback"])(
    "draws and picks the last streamed page with %s depth sorting",
    async (sort) => {
      const page = await browser.newPage({
        viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
      });
      try {
        const positions = new Float32Array(4_500 * 3);
        for (let i = 0; i < positions.length; i += 3) positions[i + 1] = -2;
        positions.set([3, 15, 0], positions.length - 3);
        await routeSplats(page, "GLB", positions);
        if (sort === "gpu") {
          await page.route("**/assets/gaussianSort.worker-*.js", (route) =>
            route.abort(),
          );
        } else if (sort === "cpu fallback") {
          await page.addInitScript(() => {
            const createComputePipeline =
              GPUDevice.prototype.createComputePipeline;
            GPUDevice.prototype.createComputePipeline = function (descriptor) {
              if (descriptor.label?.startsWith("Gaussian sort:"))
                throw new Error("Gaussian compute unavailable");
              return createComputePipeline.call(this, descriptor);
            };
          });
        }
        await page.goto(
          `${server.origin}/webgpu/fixtures.html?scenario=splats&uploadSlice=32000${sort === "cpu" ? "" : "&depthSort=gpu"}`,
        );
        const ready = page.getByText("Splats ready", { exact: true });
        const error = page.getByRole("alert");
        await ready.or(error).first().waitFor();
        if (await error.isVisible())
          throw new Error(
            (await error.textContent()) ?? "Splat streaming failed",
          );
        await expect
          .poll(async () => {
            const image = await pixels(page);
            const [red, green, blue] = rgb(image, 330, 190);
            return (
              red > 155 &&
              green < 70 &&
              blue > 75 &&
              rgb(image, 230, 190)[0] < 135
            );
          })
          .toBe(true);
        await page
          .locator("#viewer canvas")
          .click({ position: { x: 330, y: 190 } });
        expect(await page.locator("#hit").textContent()).toBe("Splat 15.00 m");
      } finally {
        await page.close();
      }
    },
  );

  it.each(["GLB", "SPZ"] as const)(
    "loads %s Gaussian tiles and depth-tests them against terrain",
    async (format) => {
      const page = await browser.newPage({
        viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
      });
      try {
        await routeSplats(
          page,
          format,
          Float32Array.of(-3, 15, 0, 3, 15, 0, 0, -2, 0),
        );
        await page.goto(
          `${server.origin}/webgpu/fixtures.html?scenario=splats`,
        );
        const ready = page.getByText("Splats ready", { exact: true });
        const error = page.getByRole("alert");
        await ready.or(error).first().waitFor();
        if (await error.isVisible())
          throw new Error(
            (await error.textContent()) ?? "Splat streaming failed",
          );
        const image = await pixels(page);
        for (const x of [130, 330]) {
          const [r, g, b] = rgb(image, x, 190);
          expect(r).toBeGreaterThan(155);
          expect(g).toBeLessThan(70);
          expect(b).toBeGreaterThan(75);
        }
        expect(rgb(image, 230, 190)[0]).toBeLessThan(135);
        expect(isBackground(rgb(image, 230, 70))).toBe(true);
        const canvas = page.locator("#viewer canvas");
        await canvas.click({ position: { x: 130, y: 190 } });
        expect(await page.locator("#hit").textContent()).toBe("Splat 15.00 m");
        await canvas.click({ position: { x: 230, y: 190 } });
        expect(await page.locator("#hit").textContent()).toBe("Ground");
      } finally {
        await page.close();
      }
    },
  );
});

describe("WebGPU mixed site", () => {
  it("flies from the globe to layered terrain and picks the visible mesh, points, and ground", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const contentRequests: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (/^\/(mesh-fixture|splat-fixture|point-fixture)\//.test(pathname))
        contentRequests.push(pathname);
    });
    const { east, north, up, originEcef } = sceneFrame();
    const positions = Float32Array.from([
      6, 15, 2, 10, 15, 2, 10, 15, -2, 6, 15, 2, 10, 15, -2, 6, 15, -2,
    ]);
    const mesh = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      materials: [
        {
          doubleSided: true,
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: { baseColorFactor: [0.18, 0.85, 0.12, 1] },
        },
      ],
      extensionsUsed: ["KHR_materials_unlit"],
      buffers: [
        {
          uri: `data:application/octet-stream;base64,${Buffer.from(positions.buffer).toString("base64")}`,
          byteLength: positions.byteLength,
        },
      ],
      bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 6,
          type: "VEC3",
          min: [6, 15, -2],
          max: [10, 15, 2],
        },
      ],
    };
    const raster = (r: number, g: number, b: number, alpha: number) =>
      sharp({
        create: {
          width: 128,
          height: 128,
          channels: 4,
          background: { r, g, b, alpha },
        },
      })
        .png()
        .toBuffer();
    try {
      const [base, overlay] = await Promise.all([
        raster(30, 90, 150, 1),
        raster(230, 180, 20, 0.5),
      ]);
      await page.route("**/webgpu-fixtures/imagery/*.png*", (route) =>
        route.fulfill({
          contentType: "image/png",
          body: new URL(route.request().url()).pathname.endsWith("/overlay.png")
            ? overlay
            : base,
        }),
      );
      await routePct1(page);
      await routeSplats(
        page,
        "SPZ",
        Float32Array.of(-2, 18, -2, 2, 18, -2, 0, -2, 0),
      );
      await page.route("**/mesh-fixture/tileset.json", (route) =>
        route.fulfill({
          json: {
            asset: { version: "1.1" },
            geometricError: 0,
            root: {
              geometricError: 0,
              refine: "REPLACE",
              content: { uri: "model.gltf" },
              boundingVolume: { box: [8, 0, 15, 2, 0, 0, 0, 2, 0, 0, 0, 0.1] },
              transform: [...east, 0, ...north, 0, ...up, 0, ...originEcef, 1],
            },
          },
        }),
      );
      await page.route("**/mesh-fixture/model.gltf", (route) =>
        route.fulfill({ json: mesh }),
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=site&dem=flat&rasterZoom=3&splats=1&resetDevice=1`,
      );
      const ready = page.getByText("Site ready", { exact: true });
      const error = page.getByRole("alert");
      await ready.or(error).first().waitFor();
      if (await error.isVisible())
        throw new Error((await error.textContent()) ?? "Mixed scene failed");
      const overview = await pixels(page);
      expect(isBackground(rgb(overview, 20, 20))).toBe(true);
      expect(isBackground(rgb(overview, 320, 240))).toBe(false);

      await page.getByRole("button", { name: "Fly to site" }).click();
      await expect
        .poll(async () => {
          const text = await page.locator("#navigation-status").textContent();
          return Number(text?.match(/^Altitude ([0-9.]+) m/)?.[1]);
        })
        .toBeLessThan(150);
      await page.getByRole("button", { name: "Use calibrated camera" }).click();
      await page.getByText("Calibrated camera", { exact: true }).waitFor();
      await ready.waitFor();
      const atSite = await pixels(page);
      expect(isBackground(rgb(atSite, 230, 70))).toBe(true);
      const [mr, mg, mb] = rgb(atSite, 480, 190);
      expect(mg).toBeGreaterThan(175);
      expect(mg).toBeGreaterThan(mr + mb);
      const [pr, pg, pb] = rgb(atSite, 230, 190);
      expect(pr).toBeGreaterThan(150);
      expect(pg).toBeLessThan(70);
      expect(pb).toBeGreaterThan(100);
      const [sr, sg, sb] = rgb(atSite, 147, 135);
      expect(sr).toBeGreaterThan(155);
      expect(sg).toBeLessThan(75);
      expect(sb).toBeGreaterThan(75);
      const [gr, gg, gb] = rgb(atSite, 345, 330);
      expect(gr).toBeGreaterThan(75);
      expect(gg).toBeGreaterThan(100);
      expect(gb).toBeGreaterThan(55);

      const canvas = page.locator("#viewer canvas");
      for (const [x, y, label] of [
        [480, 190, "Mesh 15.00 m"],
        [230, 190, "Point 15.00 m"],
        [147, 135, "Splat 18.00 m"],
        [345, 330, "Ground 0.00 m"],
      ] as const) {
        await canvas.click({ position: { x, y } });
        expect(await page.locator("#hit").textContent()).toBe(label);
      }
      const beforeReset = contentRequests.length;
      await page.getByRole("button", { name: "Recreate renderer" }).click();
      await page.getByRole("button", { name: "Renderer recreated" }).waitFor();
      const landmarks = [
        [480, 190],
        [230, 190],
        [147, 135],
        [345, 330],
      ] as const;
      await expect
        .poll(async () => {
          const restored = await pixels(page);
          return landmarks.map(([x, y]) => rgb(restored, x, y));
        })
        .toEqual(landmarks.map(([x, y]) => rgb(atSite, x, y)));
      expect(contentRequests).toHaveLength(beforeReset);
      await page
        .getByRole("button", { name: "Resume free navigation" })
        .click();
      await page.getByText("Free navigation", { exact: true }).waitFor();
      expect(isBackground(rgb(await pixels(page), 230, 70))).toBe(false);
      await page.mouse.move(320, 240);
      await page.mouse.wheel(0, -10_000);
      await page.getByText(/Altitude 15\.010 m/).waitFor();
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU decoded terrain", () => {
  it.each([
    { tile: "flat", blue: true, height: "Ground 0.00 m" },
    { tile: "ridge", blue: false, height: "Ground 50.00 m" },
    { tile: "rgb", blue: false, height: "Ground 50.00 m" },
    { tile: "gap", blue: true, height: "No ground" },
  ])(
    "renders and picks the $tile height fixture",
    async ({ tile, blue, height }) => {
      const page = await open(`scenario=terrain&dem=${tile}`);
      try {
        await page.getByText("Terrain z16", { exact: true }).waitFor();
        const image = await pixels(page);
        const center = rgb(image, 320, 240);
        expect(isBackground(center)).toBe(false);
        expect(isBlue(center)).toBe(blue);
        await page
          .locator("#viewer canvas")
          .click({ position: { x: 320, y: 240 } });
        expect(await page.locator("#hit").textContent()).toBe(height);
      } finally {
        await page.close();
      }
    },
  );
  it("draws and picks bathymetry from below sea level near the horizon", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const tile = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 126, g: 212, b: 0, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    try {
      await page.route(
        "**/webgpu-fixtures/terrain/bathymetry.png?**",
        (route) => route.fulfill({ body: tile, contentType: "image/png" }),
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=terrain&dem=bathymetry`,
      );
      await page.getByText("Terrain z10", { exact: true }).waitFor();
      const image = await pixels(page);
      expect(isBackground(rgb(image, 320, 75))).toBe(true);
      expect(isBackground(rgb(image, 320, 240))).toBe(false);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 320, y: 240 } });
      const label = await page.locator("#hit").textContent();
      const height = Number(label?.match(/^Ground (-?[0-9.]+) m$/)?.[1]);
      expect(Math.abs(height + 300)).toBeLessThan(1);
    } finally {
      await page.close();
    }
  });

  it("keeps detailed Presidio imagery while zoom-out replacements are held", async () => {
    const page = await browser.newPage({
      viewport: { width: 565, height: 850 },
    });
    const { read: readFrames } = await captureWebGpuFramePixels(page, [
      { x: 484, y: 300 },
    ]);
    const outsideBayArea = new Set<string>();
    const northwest = geodeticFromDegrees(-126, 41, 0);
    const southeast = geodeticFromDegrees(-119, 34, 0);
    let holdOverview = false;
    let holdTerrain = false;
    let releaseTerrain!: () => void;
    const terrainHeld = new Promise<void>((resolve) => {
      releaseTerrain = resolve;
    });
    let releaseOverview!: () => void;
    let overviewRequested!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseOverview = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      overviewRequested = resolve;
    });
    try {
      const [imagery, overview, masked, terrain] = await Promise.all([
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r: 32, g: 160, b: 70 },
          },
        })
          .jpeg()
          .toBuffer(),
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r: 32, g: 90, b: 200 },
          },
        })
          .jpeg()
          .toBuffer(),
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 4,
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          },
        })
          .png()
          .toBuffer(),
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r: 128, g: 64, b: 0 },
          },
        })
          .png()
          .toBuffer(),
      ]);
      const geoid = Buffer.concat([
        Buffer.from("P5\n# Offset -32\n# Scale 1\n4 3\n65535\n"),
        Buffer.alloc(24),
      ]);
      await page.route("**/presidio-data/imagery/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        const [zoom, x, y] = path
          .slice("/presidio-data/imagery/".length)
          .replace(/\.[^.]+$/, "")
          .split("/")
          .map(Number) as [number, number, number];
        const nw = tileContaining(
          northwest.longitude,
          northwest.latitude,
          zoom,
        );
        const se = tileContaining(
          southeast.longitude,
          southeast.latitude,
          zoom,
        );
        if (x < nw.x || x > se.x || y < nw.y || y > se.y)
          outsideBayArea.add(path);
        if (zoom >= 12)
          return route.fulfill({ body: imagery, contentType: "image/jpeg" });
        if (zoom >= 9) {
          if (holdOverview) {
            overviewRequested();
            await held;
          }
          return route.fulfill({ body: masked, contentType: "image/png" });
        }
        return route.fulfill({ body: overview, contentType: "image/jpeg" });
      });
      await page.route("**/presidio-data/terrain/**", async (route) => {
        if (holdTerrain) await terrainHeld;
        await route.fulfill({ body: terrain, contentType: "image/png" });
      });
      await page.route("**/presidio-data/egm96-15.pgm", (route) =>
        route.fulfill({ body: geoid, contentType: "application/octet-stream" }),
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=presidio&uploadSlice=262144`,
      );
      await page.getByText(/^Presidio imagery z1[34]$/).waitFor();
      await page
        .getByRole("link", { name: "USGS National Geospatial Program" })
        .waitFor();
      await page.waitForFunction(() => {
        const viewer = document.querySelector("#viewer")!;
        const { x, y, width, height } = viewer.getBoundingClientRect();
        viewer.dispatchEvent(
          new MouseEvent("click", {
            clientX: x + width / 2,
            clientY: y + height / 2,
          }),
        );
        const hit = document.querySelector("#hit")!.textContent;
        const elevation = Number(hit?.match(/^Ground (-?\d+\.\d+) m$/)?.[1]);
        return elevation > 31 && elevation < 33;
      });
      const canvas = page.locator("#viewer canvas");
      const bounds = await canvas.boundingBox();
      expect(bounds?.width).toBe(565);
      expect(bounds?.height).toBe(850);
      const [r, g, b] = rgb(await pixels(page), 282, 425);
      expect(g).toBeGreaterThan(120);
      expect(r).toBeLessThan(50);
      expect(b).toBeLessThan(100);

      const frame = await settled(page);
      await page.setViewportSize({ width: 920, height: 600 });
      await settled(page, frame);
      expect(await canvas.boundingBox()).toMatchObject({
        width: 920,
        height: 600,
      });
      await page.getByText(/^Presidio imagery z1[34]$/).waitFor();
      holdOverview = true;
      await page.mouse.move(460, 300);
      await page.mouse.wheel(0, 1200);
      await requested;
      await page.getByText(/Altitude [6-8][0-9]{4}\./).waitFor();
      await page.getByText(/^Presidio imagery z1[34] loading$/).waitFor();
      const stillDetailed = await pixels(page);
      const [oldRed, oldGreen, oldBlue] = rgb(stillDetailed, 460, 300);
      expect(oldGreen).toBeGreaterThan(120);
      expect(oldRed).toBeLessThan(50);
      expect(oldBlue).toBeLessThan(100);
      expect(rgb(stillDetailed, 40, 430)[2]).toBeGreaterThan(150);
      // Reverse around an anchor close to the edge of the overlap. Some of
      // the newly selected patches need data, but the anchor is already drawn.
      const zoomAnchor = 484;
      expect(rgb(stillDetailed, zoomAnchor, 300)[1]).toBeGreaterThan(120);
      holdTerrain = true;
      const beforeReversal = (await readFrames()).length;
      await page.mouse.move(zoomAnchor, 300);
      let last = await settled(page);
      for (const step of [-475, -475, -475]) {
        await page.mouse.wheel(0, step);
        last = await settled(page, last);
        const [red, green, blue] = rgb(await pixels(page), zoomAnchor, 300);
        expect(green).toBeGreaterThan(120);
        expect(red).toBeLessThan(50);
        expect(blue).toBeLessThan(100);
      }
      for (const step of [475, 475, 475]) {
        await page.mouse.wheel(0, step);
        last = await settled(page, last);
        expect(rgb(await pixels(page), zoomAnchor, 300)[2]).toBeLessThan(100);
      }
      const reversal = (await readFrames()).slice(beforeReversal);
      expect(reversal.length).toBeGreaterThanOrEqual(6);
      for (const {
        pixels: [[red, green, blue]],
      } of reversal as { pixels: [[number, number, number]] }[]) {
        expect(green).toBeGreaterThan(120);
        expect(red).toBeLessThan(50);
        expect(blue).toBeLessThan(100);
      }
      holdTerrain = false;
      releaseTerrain();
      releaseOverview();
      await page.getByText(/^Presidio imagery z(?:9|10|11)$/).waitFor();
      const [farRed, farGreen, farBlue] = rgb(await pixels(page), 460, 300);
      expect(farBlue).toBeGreaterThan(150);
      expect(farGreen).toBeLessThan(130);
      expect(farRed).toBeLessThan(60);
      expect([...outsideBayArea]).toEqual([]);
    } finally {
      releaseTerrain();
      releaseOverview();
      await page.close();
    }
  });

  it("draws geographically aligned z14 imagery over existing elevation while a finer DEM is held", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const origin = geodeticFromDegrees(-122.473, 37.803, 32.39);
    const frame = createSceneFrame(origin);
    const imageZoom = 14;
    const target = tileContaining(origin.longitude, origin.latitude, imageZoom);
    const neighbor = { ...target, x: target.x - 1 };
    const focalPixels = VIEWPORT[1] * 1.5;
    const distance =
      (focalPixels * 2 * Math.PI * WGS84_A * Math.cos(origin.latitude)) /
      (512 * 2 ** 13.25);
    const pitch = (40 * Math.PI) / 180;
    const camera = lookAt(
      [0, -distance * Math.sin(pitch), distance * Math.cos(pitch)],
      [0, 0, 0],
      [0, 1, 0],
      { viewportCssPx: VIEWPORT, verticalFov: 2 * Math.atan(1 / 3) },
    );
    const probe = ({ z, x, y }: TileId, u: number, v: number) => {
      const { west, east } = tileRectangle({ z, x, y });
      const point = geodeticToScene(frame, {
        longitude: west + (east - west) * u,
        latitude: mercatorYToLatitude((y + v) / 2 ** z),
        height: origin.height,
      });
      const [px, py] = projectToCssPx(camera, point)!;
      return { x: Math.floor(px), y: Math.floor(py) };
    };
    const probes = [
      probe(neighbor, 0.93, 0.35),
      probe(target, 0.07, 0.35),
      probe(target, 0.38, 0.75),
    ];
    const { read, waitFor } = await captureWebGpuFramePixels(page, probes);
    const coarse = [29, 66, 126] as const;
    const west = [43, 176, 103] as const;
    const north = [208, 126, 51] as const;
    const south = [189, 45, 164] as const;
    const expected = [west, north, south];
    let stage: "startup" | "overview" | "approach" = "startup";
    let releaseStartup!: () => void;
    const startup = new Promise<void>((resolve) => (releaseStartup = resolve));
    let releaseDem!: () => void;
    const dem = new Promise<void>((resolve) => (releaseDem = resolve));
    let releaseImagery!: () => void;
    const imagery = new Promise<void>((resolve) => (releaseImagery = resolve));
    const matchingElevations = (
      picks: readonly {
        position: { x: number; y: number };
        elevation: number;
      }[],
    ) => {
      const viewer = document.querySelector("#viewer")!;
      const bounds = viewer.getBoundingClientRect();
      return picks.every(({ position: { x, y }, elevation }) => {
        viewer.dispatchEvent(
          new MouseEvent("click", {
            clientX: bounds.left + x,
            clientY: bounds.top + y,
          }),
        );
        const actual = Number(
          document
            .querySelector("#hit")
            ?.textContent?.match(/^Ground (-?[0-9]+\.[0-9]+) m$/)?.[1],
        );
        return Math.abs(actual - elevation) < 0.5;
      });
    };
    const coarsePicks = probes.map((position) => ({
      position,
      elevation: origin.height,
    }));
    try {
      const [coarseImage, westImage, targetImage, baseDem, fineDem] =
        await Promise.all([
          presidioTilePng(coarse),
          presidioTilePng(west),
          presidioTilePng(north, south),
          presidioTilePng([128, 32, 100]),
          presidioTilePng([128, 92, 100]),
        ]);
      await page.route("**/presidio-data/egm96-15.pgm", (route) =>
        route.fulfill({
          body: Buffer.concat([
            Buffer.from("P5\n# Offset 0\n# Scale 1\n4 3\n65535\n"),
            Buffer.alloc(24),
          ]),
          contentType: "application/octet-stream",
        }),
      );
      await page.route("**/presidio-data/terrain/**", async (route) => {
        const tile = presidioTileFromUrl(route.request().url());
        if (stage === "startup" && tile.z >= 12) {
          await startup;
          return route.abort();
        }
        if (stage === "approach" && sameTile(target, tile)) {
          await dem;
          return route.fulfill({ body: fineDem, contentType: "image/png" });
        }
        await route.fulfill({ body: baseDem, contentType: "image/png" });
      });
      await page.route("**/presidio-data/imagery/**", async (route) => {
        const tile = presidioTileFromUrl(route.request().url());
        let body = coarseImage;
        if (tile.z === imageZoom) {
          const shouldPublish = stage === "approach";
          await imagery;
          if (!shouldPublish) return route.abort();
          if (sameTile(target, tile)) body = targetImage;
          if (sameTile(neighbor, tile)) body = westImage;
        }
        await route.fulfill({ body, contentType: "image/png" });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=presidio`,
      );
      await settled(page);
      // Establish a coarse terrain cut without warming the fine DEM or imagery.
      await page.mouse.move(320, 240);
      await page.mouse.wheel(0, 1200);
      await page.getByText(/^Altitude [2-9][0-9]{4}\./).waitFor();
      stage = "overview";
      releaseStartup();
      await page.getByText(/^Presidio imagery z(?:9|10|11)$/).waitFor();
      await page.waitForFunction(matchingElevations, [
        { position: { x: 320, y: 240 }, elevation: origin.height },
      ]);

      stage = "approach";
      const requested = page.waitForRequest((request) => {
        const url = request.url();
        return (
          url.includes("/presidio-data/terrain/") &&
          sameTile(target, presidioTileFromUrl(url))
        );
      });
      await page.mouse.wheel(0, -1200);
      await page.getByText(/^Altitude [0-9]{4}\./).waitFor();
      await waitFor(probes.map(() => coarse));
      expect(await page.evaluate(matchingElevations, coarsePicks)).toBe(true);
      const start = (await read()).length;
      const received = page.waitForResponse((response) => {
        const url = response.url();
        if (!url.includes("/presidio-data/imagery/") || !response.ok())
          return false;
        return sameTile(target, presidioTileFromUrl(url));
      });
      releaseImagery();
      expect(await (await received).finished()).toBeNull();
      await requested;
      await waitFor(expected);
      expect(await page.evaluate(matchingElevations, coarsePicks)).toBe(true);

      const beforeDem = (await read()).length;
      releaseDem();
      await page.waitForFunction(matchingElevations, [
        coarsePicks[0]!,
        { position: probes[2]!, elevation: origin.height + 60 },
      ]);
      const submitted = await read();
      expect(submitted.length).toBeGreaterThan(beforeDem);
      expect(submitted.at(-1)?.pixels).toEqual(expected);
      const detailed = probes.map(() => false);
      for (const { pixels } of submitted.slice(start)) {
        pixels.forEach((color, i) => {
          const detail = expected[i]!;
          detailed[i] ||= color.every(
            (channel, index) => channel === detail[index],
          );
          expect(color).toEqual(detailed[i] ? detail : coarse);
        });
      }
    } finally {
      releaseStartup();
      releaseImagery();
      releaseDem();
      await page.close();
    }
  });

  it("draws newly visible detail when panning within the same held terrain ancestor and a full atlas", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const center = { x: 320, y: 240 };
    const { read, waitFor } = await captureWebGpuFramePixels(page, [
      { x: center.x, y: 145 },
      center,
    ]);
    const overview = [29, 66, 126] as const;
    const first = [208, 126, 51] as const;
    const second = [43, 176, 103] as const;
    const [coarse, west, east, terrain] = await Promise.all([
      presidioTilePng(overview),
      presidioTilePng(first),
      presidioTilePng(second),
      presidioTilePng([128, 32, 100]),
    ]);
    let approaching = false;
    let releaseStartup!: () => void;
    const startup = new Promise<void>((resolve) => (releaseStartup = resolve));
    let releaseDem!: () => void;
    const dem = new Promise<void>((resolve) => (releaseDem = resolve));
    let releaseEast!: () => void;
    const eastHeld = new Promise<void>((resolve) => (releaseEast = resolve));
    const isEast = (tile: TileId) => tile.z === 14 && tile.x >= 2621;
    try {
      await page.route("**/presidio-data/egm96-15.pgm", (route) =>
        route.fulfill({
          body: Buffer.concat([
            Buffer.from("P5\n# Offset 0\n# Scale 1\n4 3\n65535\n"),
            Buffer.alloc(24),
          ]),
          contentType: "application/octet-stream",
        }),
      );
      await page.route("**/presidio-data/terrain/**", async (route) => {
        const tile = presidioTileFromUrl(route.request().url());
        if (!approaching && tile.z >= 12) {
          await startup;
          return route.abort();
        }
        if (
          approaching &&
          tile.z === 14 &&
          tile.y === 6331 &&
          (tile.x === 2618 || tile.x >= 2621)
        )
          await dem;
        await route.fulfill({ body: terrain, contentType: "image/png" });
      });
      await page.route("**/presidio-data/imagery/**", async (route) => {
        const tile = presidioTileFromUrl(route.request().url());
        if (!approaching && tile.z === 14) {
          await startup;
          return route.abort();
        }
        if (tile.z > 0 && tile.z < 14) return route.fulfill({ status: 404 });
        if (isEast(tile)) await eastHeld;
        const body =
          approaching && tile.z === 14 ? (isEast(tile) ? east : west) : coarse;
        await route.fulfill({ body, contentType: "image/png" });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=presidio&rasterCapacity=2`,
      );
      await settled(page);
      await page.mouse.move(center.x, center.y);
      await page.mouse.wheel(0, 1200);
      await page.getByText(/^Altitude [2-9][0-9]{4}\./).waitFor();
      releaseStartup();
      await page.getByText("Presidio imagery z0", { exact: true }).waitFor();

      approaching = true;
      await page.mouse.wheel(0, -1200);
      await waitFor([first, overview]);

      const destination = page.waitForRequest(
        (request) =>
          request.url().includes("/presidio-data/terrain/") &&
          sameTile(presidioTileFromUrl(request.url()), {
            z: 14,
            x: 2621,
            y: 6331,
          }),
      );
      const received = page.waitForResponse(
        (response) =>
          response.url().includes("/presidio-data/imagery/") &&
          response.ok() &&
          isEast(presidioTileFromUrl(response.url())),
      );
      const pan = (await read()).length;
      // After two drags, the first fine tile is offscreen, but its z10
      // terrain ancestor still covers the new center.
      for (let step = 0; step < 2; step += 1) {
        const frame = await settled(page);
        await page.mouse.move(570, center.y);
        await page.mouse.down();
        await page.mouse.move(70, center.y);
        await page.mouse.up();
        await settled(page, frame);
      }
      await waitFor([overview, overview]);
      await destination;
      releaseEast();
      expect(await (await received).finished()).toBeNull();
      await waitFor([overview, second]);
      for (const {
        pixels: [color],
      } of (await read()).slice(pan)) {
        expect([first, overview, second]).toContainEqual(color);
      }
    } finally {
      releaseStartup();
      releaseDem();
      releaseEast();
      await page.close();
    }
  });

  it("keeps regional imagery while finer requests fill the raster budget", async () => {
    const page = await browser.newPage({
      viewport: { width: 920, height: 600 },
    });
    let releaseFine!: () => void;
    let requestFine!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseFine = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      requestFine = resolve;
    });
    let returning = false;
    try {
      const [world, regional, terrain] = await Promise.all(
        [
          { r: 32, g: 90, b: 200 },
          { r: 203, g: 76, b: 46 },
          { r: 128, g: 64, b: 0 },
        ].map((background) =>
          sharp({
            create: { width: 256, height: 256, channels: 3, background },
          })
            .png()
            .toBuffer(),
        ),
      );
      await page.route("**/presidio-data/imagery/**", async (route) => {
        const zoom = Number(
          new URL(route.request().url()).pathname.split("/")[3],
        );
        if (zoom >= 12) {
          if (returning) requestFine();
          await held;
        }
        await route.fulfill({
          body: zoom < 9 ? world! : regional!,
          contentType: "image/png",
        });
      });
      await page.route("**/presidio-data/terrain/**", (route) =>
        route.fulfill({ body: terrain!, contentType: "image/png" }),
      );
      const geoid = Buffer.concat([
        Buffer.from("P5\n# Offset -32\n# Scale 1\n4 3\n65535\n"),
        Buffer.alloc(24),
      ]);
      await page.route("**/presidio-data/egm96-15.pgm", (route) =>
        route.fulfill({ body: geoid, contentType: "application/octet-stream" }),
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=presidio&rasterCapacity=2&uploadSlice=262144`,
      );
      await page.getByText(/^Presidio imagery z0 loading$/).waitFor();
      await page.mouse.move(460, 300);
      await page.mouse.wheel(0, 1200);
      await page.getByText(/^Presidio imagery z(?:9|10|11)$/).waitFor();
      const far = await pixels(page);
      const red: Rgb = [203, 76, 46];
      const isRegional = (x: number, y: number) =>
        rgb(far, x, y).every((channel, i) => channel === red[i]);
      const anchors = [];
      for (let y = 80; y < 520; y += 8) {
        for (let x = 80; x < 840; x += 8) {
          if (
            isRegional(x - 6, y) &&
            isRegional(x + 6, y) &&
            isRegional(x, y - 6) &&
            isRegional(x, y + 6)
          ) {
            anchors.push({ x, y, distance: Math.hypot(x - 460, y - 300) });
          }
        }
      }
      const anchor = anchors.sort((a, b) => a.distance - b.distance)[0];
      expect(anchor).toBeDefined();
      const { x, y } = anchor!;
      returning = true;
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -1200);
      await requested;
      await page.getByText(/Altitude [0-9]{3,4}\./).waitFor();
      expect(rgb(await pixels(page), x, y)).toEqual(red);
    } finally {
      releaseFine();
      await page.close();
    }
  });

  it("keeps imagery detail across a grazing view with a full atlas", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      const images = await Promise.all(
        Array.from({ length: 19 }, (_, z) =>
          presidioTilePng([20 + z * 10, 100, 170]),
        ),
      );
      const terrain = await presidioTilePng([128, 64, 0]);
      await page.route("**/presidio-data/imagery/**", (route) => {
        const { z } = presidioTileFromUrl(route.request().url());
        return route.fulfill({ body: images[z]!, contentType: "image/png" });
      });
      await page.route("**/presidio-data/terrain/**", (route) =>
        route.fulfill({ body: terrain, contentType: "image/png" }),
      );
      const geoid = Buffer.concat([
        Buffer.from("P5\n# Offset -32\n# Scale 1\n4 3\n65535\n"),
        Buffer.alloc(24),
      ]);
      await page.route("**/presidio-data/egm96-15.pgm", (route) =>
        route.fulfill({ body: geoid, contentType: "application/octet-stream" }),
      );
      await page.goto(
        server.origin +
          "/webgpu/fixtures.html?scenario=presidio&rasterZoom=18&rasterCapacity=8",
      );
      await page.getByText(/^Presidio imagery z\d+$/).waitFor();
      await page.mouse.move(320, 240);
      await page.mouse.down({ button: "right" });
      await page.mouse.move(320, 132);
      await page.mouse.up({ button: "right" });
      await page.getByText(/^Altitude 7[0-9]{2}\./).waitFor();
      await page.getByText(/^Presidio imagery z\d+$/).waitFor();
      const image = await pixels(page);
      expect(isBackground(rgb(image, 320, 100))).toBe(true);
      const zoomAt = (x: number, y: number) => {
        const [r, g, b] = rgb(image, x, y);
        expect([g, b]).toEqual([100, 170]);
        return (r - 20) / 10;
      };
      expect(zoomAt(35, 165)).toBeGreaterThanOrEqual(8);
      expect(zoomAt(605, 165)).toBeGreaterThanOrEqual(8);
      expect(zoomAt(320, 375)).toBeGreaterThanOrEqual(13);
      expect(zoomAt(370, 255)).toBeGreaterThanOrEqual(14);
    } finally {
      await page.close();
    }
  });

  it("converts orthometric DEM samples before drawing and picking terrain", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      await page.route("**/fixture-geoid.pgm", (route) => {
        const header = Buffer.from(
          "P5\n# Offset -100\n# Scale 0.5\n4 3\n65535\n",
        );
        const samples = [
          280, 280, 280, 280, 240, 240, 240, 240, 200, 200, 200, 200,
        ];
        const raster = Buffer.alloc(samples.length * 2);
        samples.forEach((value, i) => raster.writeUInt16BE(value, i * 2));
        return route.fulfill({ body: Buffer.concat([header, raster]) });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=terrain&dem=ridge&markerHeight=60&geoid=fixture-geoid.pgm`,
      );
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      const center = rgb(await pixels(page), 320, 240);
      expect(isBackground(center)).toBe(false);
      expect(isBlue(center)).toBe(false);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 320, y: 240 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground 78.39 m");
    } finally {
      await page.close();
    }
  });

  it.each([
    { location: "the site", query: "dem=ridge", ground: "Ground 50.00 m" },
    {
      location: "the antimeridian",
      query: "dem=right&dateLine=1",
      ground: "Ground 30.00 m",
    },
  ])(
    "clips terrain under a mesh footprint at $location while preserving a polygon hole",
    async ({ query, ground }) => {
      const page = await open(`scenario=terrain&clip=1&${query}`);
      const canvas = page.locator("#viewer canvas");
      const clippedPoints = [
        { x: 350, y: 240 },
        { x: 290, y: 240 },
      ];
      const hole = { x: 320, y: 240 };
      const outside = { x: 365, y: 240 };
      try {
        await page.getByText("Terrain z16", { exact: true }).waitFor();
        const before = await pixels(page);
        for (const point of clippedPoints)
          expect(isBlue(rgb(before, point.x, point.y))).toBe(false);

        await page.getByRole("button", { name: "Clip terrain" }).click();
        await page.getByRole("button", { name: "Restore terrain" }).waitFor();
        const clipped = await pixels(page);
        for (const point of clippedPoints) {
          expect(isBlue(rgb(clipped, point.x, point.y))).toBe(true);
          await canvas.click({ position: point });
          expect(await page.locator("#hit").textContent()).toBe("No ground");
        }
        for (const point of [hole, outside]) {
          expect(rgb(clipped, point.x, point.y)).toEqual(
            rgb(before, point.x, point.y),
          );
          await canvas.click({ position: point });
          expect(await page.locator("#hit").textContent()).toBe(ground);
        }
        await page.getByRole("button", { name: "Restore terrain" }).click();
        await page.getByRole("button", { name: "Clip terrain" }).waitFor();
        const restored = await pixels(page);
        for (const point of clippedPoints) {
          expect(rgb(restored, point.x, point.y)).toEqual(
            rgb(before, point.x, point.y),
          );
          await canvas.click({ position: point });
          expect(await page.locator("#hit").textContent()).toBe(ground);
        }
      } finally {
        await page.close();
      }
    },
  );

  it("exaggerates the drawn ridge and reports its canonical height", async () => {
    const fixture = "scenario=terrain&dem=ridge&markerHeight=60";
    const flat = await open(fixture);
    const exaggerated = await open(`${fixture}&exaggeration=1.5`);
    try {
      for (const page of [flat, exaggerated]) {
        await page.getByText("Terrain z16", { exact: true }).waitFor();
        await page
          .locator("#viewer canvas")
          .click({ position: { x: 320, y: 240 } });
        expect(await page.locator("#hit").textContent()).toBe("Ground 50.00 m");
      }
      expect(isBlue(rgb(await pixels(flat), 320, 240))).toBe(true);
      const raised = rgb(await pixels(exaggerated), 320, 240);
      expect(isBackground(raised)).toBe(false);
      expect(isBlue(raised)).toBe(false);
    } finally {
      await Promise.all([flat.close(), exaggerated.close()]);
    }
  });

  it("keeps the eye above a ridge while orbiting around a lower ground pivot", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const size = 64;
    const texels = Buffer.alloc(size * size * 3);
    for (let row = 0; row < size; row += 1) {
      for (let column = 0; column < size; column += 1) {
        const offset = (row * size + column) * 3;
        texels[offset] = 128;
        texels[offset + 1] = row < 28 || row >= 36 ? 80 : 0;
      }
    }
    const dem = await sharp(texels, {
      raw: { width: size, height: size, channels: 3 },
    })
      .png()
      .toBuffer();
    try {
      await page.route("**/webgpu-fixtures/terrain/clearance.png?**", (route) =>
        route.fulfill({ body: dem, contentType: "image/png" }),
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=terrain&dem=clearance&navigation=1&markerHeight=-5`,
      );
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      const initial = await pixels(page);
      await page.mouse.move(320, 240);
      await page.mouse.down({ button: "right" });
      await page.mouse.move(320, 100);
      await page.mouse.up({ button: "right" });
      await page.getByText(/Altitude 80\.0[01][0-9] m/).waitFor();
      const orbited = await pixels(page);
      expect(orbited.data.equals(initial.data)).toBe(false);
    } finally {
      await page.close();
    }
  });

  it("stops wheel zoom above the visible exaggerated terrain", async () => {
    const page = await open(
      "scenario=terrain&dem=ridge&exaggeration=1.5&navigation=1",
    );
    try {
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      await page.mouse.move(320, 240);
      await page.mouse.wheel(0, -22500);
      await page.getByText(/Altitude 75\.010 m/).waitFor();
      expect(isBackground(rgb(await pixels(page), 320, 240))).toBe(false);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 320, y: 240 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground 50.00 m");
    } finally {
      await page.close();
    }
  });

  it.each([1, 2])(
    "joins terrain edges across a %i-level LOD gap",
    async (gap) => {
      const page = await open(`scenario=terrain&dem=mixed&lodGap=${gap}`);
      const canvas = page.locator("#viewer canvas");
      try {
        await page
          .getByText(gap ? `Terrain z16 to z${16 + gap}` : "Terrain z16", {
            exact: true,
          })
          .waitFor();
        const image = await pixels(page);
        for (const x of [318, 321]) {
          expect(isBlue(rgb(image, x, 240))).toBe(true);
          await canvas.click({ position: { x, y: 240 } });
          const label = await page.locator("#hit").textContent();
          const height = Number(label?.match(/^Ground (-?[0-9.]+) m$/)?.[1]);
          expect(Math.abs(height - 20)).toBeLessThan(4);
        }
        expect(isBlue(rgb(image, 400, 240))).toBe(false);
        await canvas.click({ position: { x: 470, y: 240 } });
        expect(await page.locator("#hit").textContent()).toBe("Ground 50.00 m");
      } finally {
        await page.close();
      }
    },
  );

  it("joins adjacent DEM edges at a grazing angle", async () => {
    const page = await open("scenario=terrain&dem=mixed&lodGap=0&angle=low");
    try {
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      const image = await pixels(page);
      const canvas = page.locator("#viewer canvas");
      for (const x of [318, 321]) {
        expect(isBackground(rgb(image, x, 240))).toBe(false);
        await canvas.click({ position: { x, y: 240 } });
        const text = await page.locator("#hit").textContent();
        const height = Number(text?.match(/^Ground (-?[0-9.]+) m$/)?.[1]);
        expect(Math.abs(height - 35)).toBeLessThan(4);
      }
    } finally {
      await page.close();
    }
  });

  it("stops zoom above the known elevation while finer terrain is held", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ground = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 128, g: 50, b: 0 },
      },
    })
      .png()
      .toBuffer();
    try {
      await page.route(
        "**/webgpu-fixtures/terrain/flat.png?**",
        async (route) => {
          if (new URL(route.request().url()).searchParams.get("z") !== "0")
            await held;
          await route.fulfill({ contentType: "image/png", body: ground });
        },
      );
      await page.goto(
        server.origin +
          "/webgpu/fixtures.html?scenario=terrain&dem=flat&navigation=1",
      );
      await page.getByText("Terrain z0", { exact: true }).waitFor();
      const status = page.locator("#navigation-status");
      await status.filter({ hasText: "Altitude 100.000 m" }).waitFor();
      await page.locator("#viewer canvas").click({
        position: { x: VIEWPORT[0] / 2, y: VIEWPORT[1] / 2 },
      });
      const label = await page.locator("#hit").textContent();
      const pickedHeight = Number(label?.match(/^Ground (-?[\d.]+) m$/)?.[1]);
      expect(Math.abs(pickedHeight - 50)).toBeLessThan(1);
      await page.mouse.move(VIEWPORT[0] / 2, VIEWPORT[1] / 2);
      await page.mouse.wheel(0, -22500);
      await status.filter({ hasNotText: "Altitude 100.000 m" }).waitFor();
      expect(await status.textContent()).toContain("Altitude 50.010 m");
      await page.getByText("Terrain z0", { exact: true }).waitFor();
    } finally {
      release();
      await page.close();
    }
  });

  it("draws elevation while surrounding DEM responses are held", async () => {
    const page = await browser.newPage({
      viewport: { width: 640, height: 480 },
    });
    const { longitude, latitude } = sceneFrame().origin;
    const center = tileContaining(longitude, latitude, 16);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await page.route(
        "**/webgpu-fixtures/terrain/flat.png?**",
        async (route) => {
          const q = new URL(route.request().url()).searchParams;
          if (
            q.get("z") === "16" &&
            (Number(q.get("x")) !== center.x || Number(q.get("y")) !== center.y)
          )
            await held;
          const response = await route.fetch({
            url: `${server.origin}/webgpu-fixtures/terrain/ridge.png`,
          });
          await route.fulfill({ response });
        },
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=terrain&dem=flat`,
      );
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 320, y: 240 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground 50.00 m");
    } finally {
      release();
      await page.close();
    }
  });

  it("stitches pixel-center heights from both sides of a tile edge", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const origin = sceneFrame().origin;
    const boundary = tileContaining(origin.longitude, origin.latitude, 16).x;
    const active = new Set<string>();
    const overlaps = new Set<string>();
    let rootAttempts = 0;
    let rootRetried!: () => void;
    const retry = new Promise<void>((resolve) => {
      rootRetried = resolve;
    });
    try {
      await page.route(
        "**/webgpu-fixtures/terrain/seam.png?**",
        async (route) => {
          const tile = new URL(route.request().url()).searchParams;
          const key = tile.toString();
          if (active.has(key)) overlaps.add(key);
          active.add(key);
          try {
            if (tile.get("z") === "0") {
              rootAttempts += 1;
              if (rootAttempts === 1) {
                await route.fulfill({ status: 503 });
                return;
              }
              rootRetried();
            }
            const split = Math.floor(
              boundary / 2 ** (16 - Number(tile.get("z"))),
            );
            const side = Number(tile.get("x")) < split ? "left" : "right";
            const response = await route.fetch({
              url: `${server.origin}/webgpu-fixtures/terrain/${side}.png`,
            });
            await route.fulfill({ response });
          } finally {
            active.delete(key);
          }
        },
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=terrain&dem=seam`,
      );
      await retry;
      await page.getByText("Terrain z16", { exact: true }).waitFor();
      const image = await pixels(page);
      for (const x of [319, 320, 321]) {
        expect(isBackground(rgb(image, x, 240))).toBe(false);
        expect(isBlue(rgb(image, x, 240))).toBe(false);
        await page.locator("#viewer canvas").click({ position: { x, y: 240 } });
        const label = await page.locator("#hit").textContent();
        const height = Number(label?.match(/^Ground (-?[0-9.]+) m$/)?.[1]);
        expect(Math.abs(height - 20)).toBeLessThan(0.75);
      }
      expect(rootAttempts).toBe(2);
      expect([...overlaps]).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU XYZ imagery", () => {
  it.each(["tms", "wms", "wmts"] as const)(
    "places the requested %s tile over its geographic quadrant",
    async (protocol) => {
      const page = await browser.newPage({
        viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
      });
      const makeTile = (r: number, g: number, b: number) =>
        sharp({
          create: {
            width: 128,
            height: 128,
            channels: 3,
            background: { r, g, b },
          },
        })
          .png()
          .toBuffer();
      const [detail, fallback] = await Promise.all([
        makeTile(40, 180, 75),
        makeTile(210, 30, 30),
      ]);
      const half = Math.PI * WGS84_A;
      const extentMatches = (value: string | null, expected: number[]) => {
        const parsed = value?.split(",").map(Number);
        return (
          parsed?.length === 4 &&
          parsed.every((point, i) => Math.abs(point - expected[i]!) < 1e-7)
        );
      };
      try {
        await page.route("**/webgpu-fixtures/imagery/**", (route) => {
          const url = new URL(route.request().url());
          const q = url.searchParams;
          let root = false;
          let column: number | undefined;
          let row: number | undefined;
          if (
            protocol === "wms" &&
            q.get("CRS") === "EPSG:3857" &&
            q.get("REQUEST") === "GetMap"
          ) {
            const extent = q.get("BBOX");
            root = Boolean(extentMatches(extent, [-half, -half, half, half]));
            for (const x of [0, 1]) {
              for (const y of [0, 1]) {
                if (
                  extentMatches(extent, [
                    (x - 1) * half,
                    -y * half,
                    x * half,
                    (1 - y) * half,
                  ])
                ) {
                  column = x;
                  row = y;
                }
              }
            }
          } else if (protocol === "wmts" && q.get("REQUEST") === "GetTile") {
            root =
              q.get("TileMatrix") === "WebMercatorQuad:0" &&
              q.get("TileCol") === "0" &&
              q.get("TileRow") === "0";
            if (q.get("TileMatrix") === "WebMercatorQuad:1") {
              column = Number(q.get("TileCol") ?? NaN);
              row = Number(q.get("TileRow") ?? NaN);
            }
          } else if (protocol === "tms") {
            root =
              url.pathname.endsWith("/0.png") &&
              q.get("x") === "0" &&
              q.get("y") === "0";
            if (url.pathname.endsWith("/1.png")) {
              column = Number(q.get("x") ?? NaN);
              row = 1 - Number(q.get("y") ?? NaN);
            }
          }
          const valid =
            root ||
            ((column === 0 || column === 1) && (row === 0 || row === 1));
          return valid
            ? route.fulfill({
                body: column === 1 && row === 0 ? detail : fallback,
                contentType: "image/png",
              })
            : route.fulfill({ status: 400 });
        });
        await page.goto(
          `${server.origin}/webgpu/fixtures.html?scenario=raster&rasterProtocol=${protocol}&lon=45&lat=45&alt=400&geometryZoom=8&dataError=10`,
        );
        await expect
          .poll(async () => rgb(await pixels(page), 320, 240))
          .toEqual([40, 180, 75]);
      } finally {
        await page.close();
      }
    },
  );

  it("draws fine imagery when the page cannot hold its ancestor chain", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const tile = (r: number, g: number, b: number) =>
      sharp({
        create: {
          width: 128,
          height: 128,
          channels: 3,
          background: { r, g, b },
        },
      })
        .png()
        .toBuffer();
    const [coarse, fine] = await Promise.all([
      tile(220, 30, 30),
      tile(30, 40, 220),
    ]);
    let releaseDetail!: () => void;
    const detail = new Promise<void>((resolve) => {
      releaseDetail = resolve;
    });
    try {
      await page.route("**/webgpu-fixtures/imagery/*.png?**", async (route) => {
        const source = new URL(route.request().url());
        const z = Number(source.pathname.split("/").at(-1)?.split(".")[0]);
        if (z === 14) await detail;
        await route.fulfill({
          body: z === 14 ? fine : coarse,
          contentType: "image/png",
        });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=4&lat=2&alt=400&rasterZoom=14&geometryZoom=14&rasterCapacity=2&dataError=10`,
      );
      await page.getByText("Imagery z0 loading", { exact: true }).waitFor();
      const overview = await pixels(page);
      expect(rgb(overview, 320, 240)).toEqual([220, 30, 30]);
      releaseDetail();
      await expect
        .poll(async () => rgb(await pixels(page), 320, 240))
        .toEqual([30, 40, 220]);
    } finally {
      releaseDetail();
      await page.close();
    }
  });

  it("orients an asymmetric image on an ellipsoid", async () => {
    const page = await open(
      "scenario=raster&lon=0&lat=0&alt=20000000&rasterZoom=0",
    );
    try {
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const image = await pixels(page);
      const expected = [
        [290, 210, [224, 44, 24]],
        [350, 210, [36, 184, 94]],
        [290, 270, [140, 37, 213]],
        [350, 270, [233, 168, 20]],
      ] as const;
      for (const [x, y, color] of expected) {
        rgb(image, x, y).forEach((channel, i) => {
          expect(Math.abs(channel - color[i]!)).toBeLessThanOrEqual(3);
        });
      }
      expect(isBackground(rgb(image, 20, 20))).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("averages high-frequency imagery when the projected globe minifies it", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      const size = 128;
      const stripes = Buffer.alloc(size * size * 3);
      for (let x = 0; x < size; x++) {
        for (let y = 0; y < size; y++) {
          const index = (y * size + x) * 3;
          stripes.fill(x % 2 ? 255 : 0, index, index + 3);
        }
      }
      const image = await sharp(stripes, {
        raw: { width: size, height: size, channels: 3 },
      })
        .png()
        .toBuffer();
      await page.route("**/webgpu-fixtures/imagery/0.png?**", (route) =>
        route.fulfill({ body: image, contentType: "image/png" }),
      );
      await page.goto(
        server.origin +
          "/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=340000000&rasterZoom=0",
      );
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const rendered = await pixels(page);
      for (let x = 316; x <= 324; x++) {
        const red = rgb(rendered, x, 240)[0];
        expect(Math.abs(red - 128)).toBeLessThanOrEqual(3);
      }
    } finally {
      await page.close();
    }
  });

  it("softens a mixed-resolution imagery edge while preserving detail inside the tile", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    try {
      const size = 128;
      const stripes = Buffer.alloc(size * size * 3);
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const index = (y * size + x) * 3;
          stripes.fill(x % 2 ? 224 : 32, index, index + 3);
        }
      }
      const [overview, detail] = await Promise.all(
        [Buffer.alloc(stripes.length, 128), stripes].map((input) =>
          sharp(input, { raw: { width: size, height: size, channels: 3 } })
            .png()
            .toBuffer(),
        ),
      );
      await page.route("**/webgpu-fixtures/imagery/*.png?**", (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/0.png"))
          return route.fulfill({ body: overview, contentType: "image/png" });
        if (url.searchParams.get("x") === "1")
          return route.fulfill({ body: detail, contentType: "image/png" });
        return route.fulfill({ status: 404 });
      });
      await page.goto(
        server.origin +
          "/webgpu/fixtures.html?scenario=raster&lon=0&lat=5&alt=240000&rasterZoom=1&geometryZoom=0&rasterCapacity=5&rasterPageSlots=1",
      );
      await expect
        .poll(async () => rgb(await pixels(page), 350, 240))
        .toEqual([32, 32, 32]);
      const image = await pixels(page);
      expect(rgb(image, 315, 240)).toEqual([128, 128, 128]);
      expect(rgb(image, 321, 240)[0]).toBeGreaterThan(110);
      expect(rgb(image, 335, 240)).toEqual([32, 32, 32]);
    } finally {
      await page.close();
    }
  });

  it("loads closer imagery during wheel navigation and restores the globe overview", async () => {
    const page = await open(
      "scenario=raster&lon=0&lat=0&alt=30000000&rasterZoom=1&geometryZoom=0&navigation=1&levelRule=nearest",
    );
    try {
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const overview = await pixels(page);
      expect(rgb(overview, 340, 260)).toEqual([233, 168, 20]);

      await page.mouse.move(320, 240);
      await page.mouse.wheel(0, -1700);
      await page.getByText("Imagery z1", { exact: true }).waitFor();
      expect(rgb(await pixels(page), 420, 340)).toEqual([20, 199, 233]);

      await page.mouse.wheel(0, 1700);
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const returned = await pixels(page);
      expect(rgb(returned, 340, 260)).toEqual(rgb(overview, 340, 260));
      expect(isBackground(rgb(returned, 20, 20))).toBe(true);
    } finally {
      await page.close();
    }
  });

  it.each([16, 128])(
    "keeps loaded imagery through a small zoom reversal with %i atlas slots per page",
    async (slotsPerPage) => {
      const page = await browser.newPage({
        viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
      });
      try {
        const imagery = await Promise.all(
          Array.from({ length: 19 }, (_, z) =>
            sharp({
              create: {
                width: 128,
                height: 128,
                channels: 3,
                background: { r: 20 + z * 10, g: 100, b: 170 },
              },
            })
              .png()
              .toBuffer(),
          ),
        );
        await page.route("**/webgpu-fixtures/imagery/*.png*", (route) => {
          const z = Number(
            new URL(route.request().url()).pathname
              .split("/")
              .at(-1)
              ?.split(".")[0],
          );
          return route.fulfill({ body: imagery[z]!, contentType: "image/png" });
        });
        await page.goto(
          server.origin +
            `/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=1800&rasterZoom=18&geometryZoom=17&navigation=1&dataError=10&rasterCapacity=128&rasterPageSlots=${slotsPerPage}`,
        );
        const imageryReady = page.getByText(/^Imagery z[0-9]+$/);
        const foreground = async () => rgb(await pixels(page), 360, 280);
        const fine = [180, 100, 170];
        await imageryReady.waitFor();
        await expect.poll(foreground).toEqual(fine);

        const zoom = async (delta: number, altitude: RegExp) => {
          await page.mouse.wheel(0, delta);
          await page.getByText(altitude).waitFor();
          await imageryReady.waitFor();
          return foreground();
        };
        await page.mouse.move(320, 240);
        expect(await zoom(100, /^Altitude 2198\./)).toEqual(fine);
        expect(await zoom(100, /^Altitude 2685\./)).toEqual(fine);
        expect(await zoom(100, /^Altitude 3279\./)).toEqual(fine);
        expect(await zoom(-300, /^Altitude 1800\./)).toEqual(fine);

        await zoom(600, /^Altitude 5976\./);
        await expect.poll(foreground).toEqual([170, 100, 170]);
      } finally {
        await page.close();
      }
    },
  );

  it("draws neighboring tiles from separate texture arrays in one raster layer", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const colors = [
      { r: 220, g: 45, b: 30 },
      { r: 30, g: 180, b: 90 },
      { r: 120, g: 40, b: 190 },
      { r: 210, g: 160, b: 30 },
    ];
    const images = await Promise.all(
      colors.map((background) =>
        sharp({ create: { width: 128, height: 128, channels: 4, background } })
          .png()
          .toBuffer(),
      ),
    );
    try {
      await page.route("**/webgpu-fixtures/imagery/1.png?**", async (route) => {
        const { searchParams } = new URL(route.request().url());
        const index =
          Number(searchParams.get("y")) * 2 + Number(searchParams.get("x"));
        await route.fulfill({ contentType: "image/png", body: images[index]! });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=3000000&rasterZoom=1&geometryZoom=0&rasterPageSlots=1&resetDevice=1`,
      );
      await page.getByText("Imagery z1", { exact: true }).waitFor();
      const comparePages = async () => {
        const image = await pixels(page);
        const samples = [
          [300, 220],
          [340, 220],
          [300, 260],
          [340, 260],
        ] as const;
        for (const [i, [x, y]] of samples.entries()) {
          expect(rgb(image, x, y)).toEqual(Object.values(colors[i]!));
        }
      };
      await comparePages();
      await page.getByRole("button", { name: "Recreate renderer" }).click();
      await page.getByRole("button", { name: "Renderer recreated" }).waitFor();
      await comparePages();
    } finally {
      await page.close();
    }
  });

  it("composites an ordered masked overlay above the basemap", async () => {
    const page = await open(
      "scenario=raster&lon=0&lat=0&alt=20000000&rasterZoom=0&overlay=1",
    );
    try {
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const image = await pixels(page);
      rgb(image, 290, 210).forEach((channel, i) => {
        expect(Math.abs(channel - [122, 122, 129][i]!)).toBeLessThanOrEqual(2);
      });
      expect(rgb(image, 350, 210)).toEqual([36, 184, 94]);
    } finally {
      await page.close();
    }
  });

  it("keeps imagery visible while switching and cancels a superseded source", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    let releaseAlternate!: () => void;
    const alternate = new Promise<void>((resolve) => {
      releaseAlternate = resolve;
    });
    let releaseSurvey!: () => void;
    const survey = new Promise<void>((resolve) => {
      releaseSurvey = resolve;
    });
    const surveyTile = await sharp({
      create: {
        width: 128,
        height: 128,
        channels: 4,
        background: { r: 41, g: 210, b: 124 },
      },
    })
      .png()
      .toBuffer();
    try {
      await page.route(
        "**/webgpu-fixtures/imagery/*?source=alternate",
        async (route) => {
          await alternate;
          await route.continue().catch(() => {});
        },
      );
      await page.route(
        "**/webgpu-fixtures/imagery/*?source=survey",
        async (route) => {
          await survey;
          await route.fulfill({ contentType: "image/png", body: surveyTile });
        },
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=20000000&rasterZoom=0&sources=1`,
      );
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const original = rgb(await pixels(page), 350, 270);
      const source = page.getByRole("combobox", { name: "Imagery source" });

      const pendingAlternate = page.waitForRequest((request) =>
        request.url().endsWith("?source=alternate"),
      );
      await source.selectOption("alternate");
      await pendingAlternate;
      await page.getByText("Imagery z0 loading", { exact: true }).waitFor();
      expect(rgb(await pixels(page), 350, 270)).toEqual(original);

      const cancelled = page.waitForEvent("requestfailed", {
        predicate: (request) => request.url().endsWith("?source=alternate"),
      });
      const pendingSurvey = page.waitForRequest((request) =>
        request.url().endsWith("?source=survey"),
      );
      await source.selectOption("survey");
      expect((await cancelled).failure()?.errorText).toContain("ABORTED");
      await pendingSurvey;
      expect(rgb(await pixels(page), 350, 270)).toEqual(original);
      releaseAlternate();
      releaseSurvey();
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      expect(rgb(await pixels(page), 350, 270)).toEqual([41, 210, 124]);
    } finally {
      releaseAlternate();
      releaseSurvey();
      await page.close();
    }
  });

  it("restores draped imagery after recreating the device without refetching tiles", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const textures: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/webgpu-fixtures/imagery/"))
        textures.push(request.url());
    });
    try {
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=20000000&rasterZoom=0&overlay=1&resetDevice=1`,
      );
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const before = await pixels(page);
      const confirmed = textures.slice();
      expect(confirmed).toHaveLength(2);
      await page.getByRole("button", { name: "Recreate renderer" }).click();
      await page.getByRole("button", { name: "Renderer recreated" }).waitFor();
      const after = await pixels(page);
      for (const [x, y] of [
        [290, 210],
        [350, 210],
        [290, 270],
        [350, 270],
      ] as const) {
        expect(rgb(after, x, y)).toEqual(rgb(before, x, y));
      }
      expect(textures).toEqual(confirmed);
    } finally {
      await page.close();
    }
  });

  it("covers the antimeridian while sampling opposite source edges", async () => {
    const page = await open(
      "scenario=raster&lon=180&lat=0&alt=20000000&rasterZoom=0",
    );
    try {
      await page.getByText("Imagery z0", { exact: true }).waitFor();
      const image = await pixels(page);
      expect(rgb(image, 300, 210)).toEqual([36, 184, 94]);
      expect(rgb(image, 340, 210)).toEqual([224, 44, 24]);
      for (let x = 316; x <= 324; x += 1) {
        expect(isBackground(rgb(image, x, 210))).toBe(false);
      }
    } finally {
      await page.close();
    }
  });

  it.each([
    { dpr: 1, rule: "nearest", texels: "css", zoom: 0 },
    { dpr: 2, rule: "nearest", texels: "css", zoom: 0 },
    { dpr: 2, rule: "nearest", texels: "device", zoom: 1 },
    { dpr: 1, rule: "at-most", texels: "css", zoom: 1 },
    { dpr: 1, rule: undefined, texels: "css", zoom: 1 },
  ])(
    "uses imagery zoom $zoom at DPR $dpr with $rule $texels texels",
    async ({ dpr, rule, texels, zoom }) => {
      const page = await browser.newPage({
        viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
        deviceScaleFactor: dpr,
      });
      try {
        const choice = rule ? "&levelRule=" + rule : "";
        await page.goto(
          `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=30000000&rasterZoom=1&geometryZoom=0&texels=${texels}${choice}`,
        );
        await page.getByText(`Imagery z${zoom}`, { exact: true }).waitFor();
        const color = rgb(await pixels(page), 340 * dpr, 260 * dpr);
        expect(color).toEqual(zoom === 1 ? [20, 199, 233] : [233, 168, 20]);
      } finally {
        await page.close();
      }
    },
  );

  it("keeps the cropped ancestor visible while a failed raster tile retries", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    let releaseHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    let attempts = 0;
    let retryArrived!: () => void;
    const retried = new Promise<void>((resolve) => {
      retryArrived = resolve;
    });
    try {
      const southEast = (url: string) => {
        const tile = new URL(url);
        return (
          tile.pathname.endsWith("/imagery/1.png") &&
          tile.searchParams.get("x") === "1" &&
          tile.searchParams.get("y") === "1"
        );
      };
      await page.route("**/webgpu-fixtures/imagery/1.png?**", async (route) => {
        if (southEast(route.request().url())) {
          attempts += 1;
          if (attempts === 1) {
            await route.fulfill({ status: 503 });
            return;
          }
          retryArrived();
          await held;
        }
        if (new URL(route.request().url()).searchParams.get("x") === "0") {
          const response = await route.fetch({
            url: `${server.origin}/webgpu-fixtures/imagery/masked.png`,
          });
          await route.fulfill({ response });
        } else {
          await route.continue();
        }
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=1000000&rasterZoom=1&geometryZoom=0&rasterPageSlots=1`,
      );
      await retried;
      await page.getByText("Imagery z0 loading", { exact: true }).waitFor();
      const overview = await pixels(page);
      const ancestor = rgb(overview, 420, 340);
      expect(ancestor[0]).toBeGreaterThan(180);
      expect(ancestor[1]).toBeGreaterThan(130);
      expect(ancestor[2]).toBeLessThan(60);
      releaseHeld();
      await page.getByText("Imagery z1", { exact: true }).waitFor();
      const detailed = await pixels(page);
      expect(attempts).toBe(2);
      expect(rgb(detailed, 420, 340)).toEqual([20, 199, 233]);
      expect(rgb(detailed, 220, 340)).toEqual([64, 89, 115]);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 420, y: 340 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground zoom 0");
    } finally {
      releaseHeld();
      await page.close();
    }
  });
});

describe("WebGPU raster source availability", () => {
  it("loads a regional ancestor when the service has no detailed tile", async () => {
    const page = await browser.newPage({
      viewport: { width: 640, height: 480 },
    });
    try {
      const tile = (r: number, g: number, b: number) =>
        sharp({
          create: {
            width: 128,
            height: 128,
            channels: 3,
            background: { r, g, b },
          },
        })
          .png()
          .toBuffer();
      const [world, regional] = await Promise.all([
        tile(32, 90, 200),
        tile(203, 76, 46),
      ]);
      await page.route("**/webgpu-fixtures/imagery/**", (route) => {
        const name = new URL(route.request().url()).pathname.split("/").at(-1);
        if (name === "2.png") return route.fulfill({ status: 404 });
        return route.fulfill({
          contentType: "image/png",
          body: name === "1.png" ? regional : world,
        });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&lon=0&lat=0&alt=1000000&rasterZoom=2&geometryZoom=0`,
      );
      await expect
        .poll(async () => rgb(await pixels(page), 420, 340))
        .toEqual([203, 76, 46]);
    } finally {
      await page.close();
    }
  });
});

describe("Tiled VTK.js globe demo", () => {
  it("keeps the globe under streamed meshes, points and splats in the validation view", async () => {
    const page = await browser.newPage({
      viewport: { width: 800, height: 540 },
    });
    try {
      const makeRaster = (r: number, g: number, b: number) =>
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
      const [overview, southern, imagery, world] = await Promise.all([
        makeRaster(40, 82, 150),
        makeRaster(242, 242, 242),
        makeRaster(32, 97, 54),
        sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r: 40, g: 82, b: 150 },
          },
        })
          .composite([
            {
              input: {
                create: {
                  width: 256,
                  height: 128,
                  channels: 3,
                  background: { r: 242, g: 242, b: 242 },
                },
              },
              top: 128,
              left: 0,
            },
          ])
          .png()
          .toBuffer(),
      ]);
      await page.route(
        "https://basemap.nationalmap.gov/**/tile/**",
        (route) => {
          const [z, y] = new URL(route.request().url()).pathname
            .split("/")
            .slice(-3)
            .map(Number) as [number, number, number];
          return route.fulfill({
            body:
              z >= 16
                ? imagery
                : z === 0
                  ? world
                  : y >= 2 ** (z - 1)
                    ? southern
                    : overview,
            contentType: "image/png",
            headers: { "Access-Control-Allow-Origin": "*" },
          });
        },
      );
      await page.goto(
        server.origin + "/webgpu/fixtures.html?scenario=globe-assets",
      );
      await page.getByText("Site ready", { exact: true }).waitFor();
      await expect
        .poll(async () => rgb(await pixels(page), 400, 270))
        .toEqual([32, 97, 54]);
      const diagnostics = page.getByText("Memory and streaming", {
        exact: true,
      });
      await diagnostics.click();
      await expect
        .poll(() => page.locator("#globe-memory-summary").textContent())
        .toMatch(/Renderer memory [1-9][0-9.]* MB · Budget [1-9][0-9.]* MB/);
      await page.getByRole("heading", { name: "Gaussian splats" }).waitFor();
      await diagnostics.click();
      await page.mouse.move(400, 270);
      await page.mouse.wheel(0, 5_200);
      await page.getByText(/Altitude [12][0-9]{7}\./).waitFor();
      await expect
        .poll(async () => rgb(await pixels(page), 400, 373))
        .toEqual([40, 82, 150]);
      await page.getByRole("button", { name: "Fit site" }).click();
      await page.getByText("Site ready", { exact: true }).waitFor();
      const image = await pixels(page);
      for (const hasColor of [
        ([r, g, b]: Rgb) => r > 150 && g > 75 && b < 70,
        ([r, g, b]: Rgb) => r > 180 && g < 100 && b > 100,
        ([r, g, b]: Rgb) => r < 120 && g > 120 && b > 120,
      ]) {
        let found = false;
        for (let i = 0; i < image.data.length && !found; i += 3)
          found = hasColor([
            image.data[i]!,
            image.data[i + 1]!,
            image.data[i + 2]!,
          ]);
        expect(found).toBe(true);
      }
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU globe navigation", () => {
  it("keeps the globe in view through an off-center horizontal and vertical right drag", async () => {
    const page = await open("scenario=navigation&lon=5&lat=35&alt=20000000");
    try {
      let frame = await settled(page);
      const readCenter = () =>
        page.evaluate(() => {
          document.querySelector("#viewer")!.dispatchEvent(
            new MouseEvent("click", {
              clientX: 320,
              clientY: 240,
            }),
          );
          return document.querySelector("#hit")!.textContent;
        });
      const first = await readCenter();
      await page.mouse.move(397, 261);
      await page.mouse.down({ button: "right" });
      for (const [x, y] of [
        [430, 261],
        [467, 261],
        [472, 237],
        [472, 187],
        [471, 113],
      ] as const) {
        await page.mouse.move(x, y);
        frame = await settled(page, frame);
        const status = await page.locator("#navigation-status").textContent();
        const values = status?.match(
          /Altitude ([0-9.]+) m \| Roll ([0-9.]+) deg/,
        );
        expect(values).toBeTruthy();
        expect(Math.abs(Number(values![1]) - 20_000_000)).toBeLessThan(30_000);
        expect(Number(values![2])).toBeLessThan(0.4);
        expect(await readCenter()).toMatch(/^Ground -?[0-9.]+, -?[0-9.]+$/);
        expect(await readCenter()).not.toEqual(first);
      }
      await page.mouse.move(397, 261);
      await settled(page, frame);
      expect(await readCenter()).toEqual(first);
      await page.mouse.up({ button: "right" });
    } finally {
      await page.close();
    }
  });

  it("softens a one-pixel pan near the globe's limb", async () => {
    const page = await open("scenario=navigation&lon=5&lat=35&alt=20000000");
    try {
      const frame = await settled(page);
      const image = await pixels(page);
      let edge = 320;
      for (let x = edge; x < image.width; x += 1) {
        if (!isBackground(rgb(image, x, 240))) edge = x;
      }
      expect(edge).toBeGreaterThan(400);
      const longitudeAtCenter = async () => {
        await page
          .locator("#viewer canvas")
          .click({ position: { x: 320, y: 240 } });
        const hit = await page.locator("#hit").textContent();
        expect(hit).toMatch(/^Ground -?[0-9.]+, -?[0-9.]+$/);
        return Number(hit!.split(",")[1]);
      };
      const before = await longitudeAtCenter();
      await page.mouse.move(edge - 1, 240);
      await page.mouse.down();
      await page.mouse.move(edge, 240);
      await page.mouse.up();
      await settled(page, frame);
      const movement = Math.abs((await longitudeAtCenter()) - before);
      expect(movement).toBeGreaterThan(0.05);
      expect(movement).toBeLessThan(2);
    } finally {
      await page.close();
    }
  });

  it("preserves the image heading on the first drag pixel after an off-center zoom", async () => {
    const page = await open("scenario=navigation&lon=5&lat=35&alt=20000000");
    try {
      const beforeWheel = await settled(page);
      await page.mouse.move(396, 278);
      await page.mouse.wheel(0, -850);
      const beforePan = await settled(page, beforeWheel);
      const groundAt = (x: number) =>
        page.evaluate((px) => {
          document.querySelector("#viewer")!.dispatchEvent(
            new MouseEvent("click", {
              clientX: px,
              clientY: 278,
            }),
          );
          const hit = document.querySelector("#hit")!.textContent;
          const match = hit?.match(/^Ground (-?[0-9.]+), (-?[0-9.]+)$/);
          return match?.slice(1).map(Number) ?? [];
        }, x);
      const heading = async () => {
        const [leftLat, leftLon] = await groundAt(384);
        const [rightLat, rightLon] = await groundAt(400);
        return Math.atan2(
          rightLat! - leftLat!,
          (rightLon! - leftLon!) *
            Math.cos(((rightLat! + leftLat!) * Math.PI) / 360),
        );
      };
      const start = await heading();
      await page.mouse.move(396, 278);
      await page.mouse.down();
      await page.mouse.move(397, 278);
      await settled(page, beforePan);
      const end = await heading();
      expect(Math.abs(((end - start) * 180) / Math.PI)).toBeLessThan(0.5);
      await page.mouse.up();
    } finally {
      await page.close();
    }
  });

  it("keeps a grabbed ground point under the cursor through a pan and off-center orbit", async () => {
    const page = await open("scenario=navigation&lon=5&lat=35&alt=160000");
    try {
      const frame = await settled(page);
      const hit = page.locator("#hit");
      const canvas = page.locator("#viewer canvas");
      const readGround = async (x: number, y: number) => {
        await canvas.evaluate(
          (element, { x, y }) => {
            const bounds = element.getBoundingClientRect();
            element.dispatchEvent(
              new MouseEvent("click", {
                bubbles: true,
                clientX: bounds.left + x,
                clientY: bounds.top + y,
              }),
            );
          },
          { x, y },
        );
        const text = await hit.textContent();
        const match = text?.match(/^Ground (-?[0-9.]+), (-?[0-9.]+)/);
        expect(match).toBeTruthy();
        return [Number(match![1]), Number(match![2])] as const;
      };
      const origin = await readGround(408, 255);
      await page.mouse.move(408, 255);
      await page.mouse.down();
      await page.mouse.move(463, 291, { steps: 4 });
      const pannedFrame = await settled(page, frame);
      const moved = await readGround(463, 291);
      expect(Math.abs(moved[0] - origin[0])).toBeLessThan(0.0002);
      expect(Math.abs(moved[1] - origin[1])).toBeLessThan(0.0002);
      await page.mouse.up();

      await page.mouse.move(463, 291);
      await page.mouse.wheel(0, -300);
      const zoomedFrame = await settled(page, pannedFrame);
      const zoomed = await readGround(463, 291);
      const right = await readGround(464, 291);
      const down = await readGround(463, 292);
      const centerBeforeOrbit = await readGround(320, 240);
      await page.mouse.move(463, 291);
      await page.mouse.down({ button: "right" });
      await page.mouse.move(511, 234, { steps: 4 });
      await settled(page, zoomedFrame);
      const rotated = await readGround(463, 291);
      const latitude = rotated[0] - zoomed[0];
      const longitude = rotated[1] - zoomed[1];
      const rightLat = right[0] - zoomed[0];
      const rightLon = right[1] - zoomed[1];
      const downLat = down[0] - zoomed[0];
      const downLon = down[1] - zoomed[1];
      const determinant = rightLat * downLon - downLat * rightLon;
      const xDrift = (latitude * downLon - longitude * downLat) / determinant;
      const yDrift = (longitude * rightLat - latitude * rightLon) / determinant;
      expect(Math.hypot(xDrift, yDrift)).toBeLessThan(1);
      const centerAfterOrbit = await readGround(320, 240);
      expect(
        Math.hypot(
          centerAfterOrbit[0] - centerBeforeOrbit[0],
          centerAfterOrbit[1] - centerBeforeOrbit[1],
        ),
      ).toBeGreaterThan(10 * Math.hypot(rightLat, rightLon));
      await page.mouse.up({ button: "right" });
    } finally {
      await page.close();
    }
  });

  it("keeps the local image heading through an off-center globe zoom", async () => {
    const page = await open("scenario=navigation&lon=5&lat=35&alt=20000000");
    try {
      const frame = await settled(page);
      const canvas = page.locator("#viewer canvas");
      const ground = async (x: number) => {
        await canvas.click({ position: { x, y: 278 } });
        const text = await page.locator("#hit").textContent();
        const match = text?.match(/^Ground (-?[0-9.]+), (-?[0-9.]+)/);
        expect(match).toBeTruthy();
        return [Number(match![1]), Number(match![2])] as const;
      };
      const heading = async () => {
        const left = await ground(391);
        const right = await ground(399);
        return Math.atan2(
          right[0] - left[0],
          (right[1] - left[1]) *
            Math.cos(((right[0] + left[0]) * Math.PI) / 360),
        );
      };
      const before = await heading();
      await page.mouse.move(395, 278);
      await page.mouse.wheel(0, -850);
      await settled(page, frame);
      const after = await heading();
      expect(Math.abs(((after - before) * 180) / Math.PI)).toBeLessThan(1.5);
    } finally {
      await page.close();
    }
  });

  it("zooms from orbit to a centimeter above ground and back", async () => {
    const page = await open("scenario=navigation&lon=0&lat=0&alt=20000000");
    try {
      await settled(page);
      const status = page.locator("#navigation-status");
      expect(await status.textContent()).toContain("Altitude 20000000.000 m");
      await page.mouse.move(320, 240);
      await page.mouse.wheel(0, -22500);
      await page.getByText(/Altitude 0\.010 m/).waitFor();
      expect(isBackground(rgb(await pixels(page), 340, 230))).toBe(false);
      await page.mouse.wheel(0, 22500);
      await page.getByText(/Altitude 20000000\.000 m/).waitFor();
      const image = await pixels(page);
      expect(isBackground(rgb(image, 320, 240))).toBe(false);
      expect(isBackground(rgb(image, 20, 20))).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("flies across the antimeridian and fits the target extent", async () => {
    const page = await open("scenario=navigation&lon=120&lat=20&alt=20000000");
    try {
      await settled(page);
      await page.getByRole("button", { name: "Fly to site" }).click();
      await page.getByText(/Altitude 105\.000 m/).waitFor();
      const image = await pixels(page);
      expect(isBackground(rgb(image, 320, 240))).toBe(false);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 320, y: 240 } });
      const hit = await page.locator("#hit").textContent();
      expect(hit).toBe("Ground 37.774900, -122.419400");
      await page.mouse.move(320, 240);
      await page.mouse.wheel(0, -500);
      await page.getByText(/Altitude 38\./).waitFor();
      await page.getByRole("button", { name: "Fit site" }).click();
      await page.getByText(/Altitude 105\.000 m/).waitFor();
    } finally {
      await page.close();
    }
  });

  it("keeps the horizon level throughout an off-center upward orbit", async () => {
    const page = await open("scenario=navigation&lon=-30&lat=55&alt=1000000");
    try {
      await settled(page);
      const status = page.locator("#navigation-status");
      await page.mouse.move(500, 350);
      await page.mouse.down({ button: "right" });
      for (const [x, y] of [
        [504, 322],
        [510, 290],
        [519, 251],
        [530, 212],
        [536, 180],
        [540, 153],
        [540, 100],
        [540, 64],
      ]) {
        const before = await status.textContent();
        await page.mouse.move(x!, y!);
        await expect.poll(() => status.textContent()).not.toBe(before);
        expect(await status.textContent()).toMatch(/Roll 0\.000 deg/);
      }
      await page.mouse.up({ button: "right" });
      const altitude = (await status.textContent())?.match(
        /Altitude ([0-9.]+) m/,
      );
      expect(Number(altitude?.[1])).toBeLessThan(200_000);
      expect(isBackground(rgb(await pixels(page), 500, 350))).toBe(false);
    } finally {
      await page.close();
    }
  });

  it("keeps the horizon level across successive orbits", async () => {
    const page = await open("scenario=navigation&lon=-30&lat=55&alt=1000000");
    try {
      let frame = await settled(page);
      for (const dx of [95, -130, 61]) {
        await page.mouse.move(320, 240);
        await page.mouse.down({ button: "right" });
        await page.mouse.move(320 + dx, 168, { steps: 3 });
        await page.mouse.up({ button: "right" });
        frame = await settled(page, frame);
        const status = await page.locator("#navigation-status").textContent();
        expect(status).toMatch(/Roll 0\.000 deg/);
        expect(isBackground(rgb(await pixels(page), 320, 240))).toBe(false);
      }
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU startup", () => {
  it.each(["missing API", "missing adapter"] as const)(
    "reports that the root explorer requires WebGPU with a %s",
    async (failure) => {
      const page = await browser.newPage();
      try {
        await page.addInitScript((mode) => {
          Object.defineProperty(navigator, "gpu", {
            value:
              mode === "missing API"
                ? undefined
                : { requestAdapter: async () => null },
          });
        }, failure);
        await page.goto(server.origin);
        const message = page.locator("#message");
        await message.waitFor({ state: "visible" });
        expect(await message.textContent()).toMatch(/WebGPU required/i);
        expect(await page.locator("#viewer canvas").count()).toBe(0);
      } finally {
        await page.close();
      }
    },
  );

  it.each(["missing API", "missing adapter"] as const)(
    "shows a visible error for a %s",
    async (failure) => {
      const page = await browser.newPage();
      try {
        await page.addInitScript((mode) => {
          Object.defineProperty(navigator, "gpu", {
            value:
              mode === "missing API"
                ? undefined
                : {
                    requestAdapter: async () => null,
                  },
          });
        }, failure);
        await page.goto(`${server.origin}/webgpu/fixtures.html?scenario=globe`);
        const alert = page.getByRole("alert");
        await alert.waitFor({ state: "visible" });
        expect(await alert.textContent()).toMatch(/WebGPU is unavailable/);
      } finally {
        await page.close();
      }
    },
  );
});

describe("WebGPU surface coverage", () => {
  it("preserves both visible regions when a full atlas receives an unrelated tile", async () => {
    const page = await browser.newPage({
      viewport: { width: 640, height: 480 },
    });
    const { read: readFrames } = await captureWebGpuFramePixels(page, [
      { x: 150, y: 120 },
      { x: 400, y: 120 },
    ]);
    const west = [24, 196, 68];
    const east = [221, 172, 42];
    const revisedWest = [170, 42, 206];
    try {
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=coverage-transition&raster=1`,
      );
      await expect
        .poll(async () => (await readFrames()).at(-1)?.pixels)
        .toEqual([west, east]);
      const start = (await readFrames()).length;
      let frame = await settled(page);
      await page.evaluate(() => {
        location.hash = "step=1";
      });
      frame = await settled(page, frame);
      const blocked = (await readFrames()).slice(start);
      expect(blocked.length).toBeGreaterThan(0);
      for (const { pixels } of blocked) expect(pixels).toEqual([west, east]);

      const replacement = (await readFrames()).length;
      await page.evaluate(() => {
        location.hash = "step=2";
      });
      await settled(page, frame);
      await expect
        .poll(async () => (await readFrames()).at(-1)?.pixels)
        .toEqual([revisedWest, east]);
      for (const { pixels } of (await readFrames()).slice(replacement)) {
        expect(pixels[1]).toEqual(east);
        expect([west, revisedWest]).toContainEqual(pixels[0]);
      }
    } finally {
      await page.close();
    }
  });

  it("keeps overlapping imagery through a full-atlas pan and reversal", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    const { read, waitFor } = await captureWebGpuFramePixels(page, [
      { x: 160, y: 120 },
      { x: 480, y: 120 },
      { x: 160, y: 360 },
      { x: 480, y: 360 },
    ]);
    const coarse = [24, 54, 91] as const;
    const initial = [
      [184, 46, 56],
      [200, 113, 29],
      [125, 46, 171],
      [29, 165, 64],
    ] as const;
    const ready = [216, 174, 26] as const;
    const delayed = [41, 140, 211] as const;
    const ancestor = [187, 67, 134] as const;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      const makeTile = ([r, g, b]: Rgb) =>
        sharp({
          create: {
            width: 128,
            height: 128,
            channels: 3,
            background: { r, g, b },
          },
        })
          .png()
          .toBuffer();
      const [world, nw, ne, sw, se, nextReady, nextDelayed, parent] =
        await Promise.all(
          [coarse, ...initial, ready, delayed, ancestor].map(makeTile),
        );
      const north = 8191;
      const south = 8192;
      const west = 8191;
      const east = 8192;
      const before = new Map([
        [`${west}/${north}`, nw!],
        [`${east}/${north}`, ne!],
        [`${west}/${south}`, sw!],
        [`${east}/${south}`, se!],
      ]);
      let missingRequested = false;
      await page.route("**/webgpu-fixtures/imagery/*.png?**", async (route) => {
        const url = new URL(route.request().url());
        const z = Number(url.pathname.split("/").at(-1)?.split(".")[0]);
        const x = Number(url.searchParams.get("x"));
        const y = Number(url.searchParams.get("y"));
        let body = world!;
        if (z === 14) {
          if (x === east + 1 && y === south + 1) {
            missingRequested = true;
            await route.fulfill({ status: 404 });
            return;
          }
          if (x === east && y === south + 1) {
            await held;
            body = nextDelayed!;
          } else if (x === east + 1 && y === south) {
            body = nextReady!;
          } else {
            body = before.get(`${x}/${y}`) ?? world!;
          }
        } else if (z === 13 && x === east / 2 && y === south / 2) {
          body = parent!;
        }
        await route.fulfill({ body, contentType: "image/png" });
      });
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=raster&navigation=1&lon=0&lat=0&alt=2400&rasterZoom=14&geometryZoom=14&rasterCapacity=5&dataError=10&uploadSlice=65536`,
      );
      await page.getByText("Imagery z14", { exact: true }).waitFor();
      await waitFor(initial);

      const after = async (start: number, previous: readonly Rgb[]) => {
        const captures = (await read()).slice(start);
        const firstChange = captures.findIndex(
          ({ pixels }) => JSON.stringify(pixels) !== JSON.stringify(previous),
        );
        expect(firstChange).toBeGreaterThanOrEqual(0);
        return captures.slice(firstChange);
      };

      const panStart = (await read()).length;
      await page.mouse.move(555, 450);
      await page.mouse.down();
      // Move by one z14 tile diagonally. Only the original southeast tile
      // remains on screen, now at the upper left.
      await page.mouse.move(131, 26);
      const withFallback = [initial[3], ready, ancestor, ancestor];
      await waitFor(withFallback);
      expect(missingRequested).toBe(true);

      for (const { pixels } of await after(panStart, initial)) {
        expect(pixels[0]).toEqual(initial[3]);
        expect([coarse, ancestor, ready]).toContainEqual(pixels[1]);
        expect([coarse, ancestor]).toContainEqual(pixels[2]);
        expect([coarse, ancestor]).toContainEqual(pixels[3]);
      }

      const releaseStart = (await read()).length;
      const complete = [initial[3], ready, delayed, ancestor];
      release();
      await waitFor(complete);
      for (const { pixels } of (await read()).slice(releaseStart)) {
        expect(pixels[0]).toEqual(initial[3]);
        expect(pixels[1]).toEqual(ready);
        expect([ancestor, delayed]).toContainEqual(pixels[2]);
        expect(pixels[3]).toEqual(ancestor);
      }

      const reverse = (await read()).length;
      await page.mouse.move(555, 450);
      await waitFor(initial);
      await page.mouse.up();
      for (const { pixels } of await after(reverse, complete)) {
        expect(pixels[3]).toEqual(initial[3]);
        for (let i = 0; i < 3; i++) {
          expect([coarse, initial[i]]).toContainEqual(pixels[i]);
        }
      }
    } finally {
      release();
      await page.close();
    }
  });

  it("keeps the visible globe covered with a four-patch budget", async () => {
    const page = await open("scenario=budget&lon=0&lat=0&alt=1000000");
    try {
      await settled(page);
      const image = await pixels(page);
      for (let y = 30; y < image.height; y += 60) {
        for (let x = 30; x < image.width; x += 60) {
          expect(isBackground(rgb(image, x, y)), `pixel ${x}, ${y}`).toBe(
            false,
          );
        }
      }
    } finally {
      await page.close();
    }
  });

  it("keeps the same visible mesh when a coarse DEM has no finer samples", async () => {
    const query = "scenario=source-limit&alt=1000";
    const base = await open(`${query}&dataError=0`);
    const coarse = await open(`${query}&dataError=100`);
    try {
      await Promise.all([settled(base), settled(coarse)]);
      const reference = await pixels(base);
      const actual = await pixels(coarse);
      for (const [x, y] of [
        [150, 125],
        [250, 275],
        [420, 360],
        [480, 200],
      ] as const) {
        const expected = rgb(reference, x, y);
        expect(isBackground(expected)).toBe(false);
        expect(rgb(actual, x, y), `pixel ${x}, ${y}`).toEqual(expected);
      }
    } finally {
      await Promise.all([base.close(), coarse.close()]);
    }
  });

  it.each([
    { slots: 4, transition: 0, refines: false },
    { slots: 5, transition: 0, refines: true },
    { slots: 4, transition: 1, refines: true },
  ])(
    "shows the parent until children can replace it with $slots slots and transition allowance $transition",
    async ({ slots, transition, refines }) => {
      const page = await open(
        `scenario=coverage-transition&slots=${slots}&transition=${transition}`,
      );
      try {
        let frame = await settled(page);
        for (let step = 0; step <= 4; step += 1) {
          if (step > 0) {
            await page.evaluate((index) => {
              window.location.hash = `refined=1&step=${index}`;
            }, step);
            frame = await settled(page, frame);
          }
          const image = await pixels(page);
          for (const [x, y] of [
            [180, 100],
            [420, 100],
            [180, 360],
            [420, 360],
          ] as const) {
            const color = rgb(image, x, y);
            expect(isBackground(color), `frame ${step} at ${x}, ${y}`).toBe(
              false,
            );
            expect(isBlue(color), `frame ${step} at ${x}, ${y}`).toBe(
              step === 4 && refines,
            );
          }
          await page
            .locator("#viewer canvas")
            .click({ position: { x: 420, y: 360 } });
          expect(await page.locator("#hit").textContent()).toBe(
            step === 4 && refines ? "Ground zoom 1" : "Ground zoom 0",
          );
        }
        await page
          .locator("#viewer canvas")
          .click({ position: { x: 330, y: 70 } });
        expect(await page.locator("#hit").textContent()).toBe("No ground");
      } finally {
        await page.close();
      }
    },
  );

  it("keeps a calibrated overview while a surface response is held", async () => {
    const page = await browser.newPage({
      viewport: { width: VIEWPORT[0], height: VIEWPORT[1] },
    });
    let releaseHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const isHeldTile = (url: string) =>
      new URL(url).searchParams.get("tile") === "1/1/1";
    try {
      await page.route("**/webgpu-fixtures/height.json?**", async (route) => {
        if (isHeldTile(route.request().url())) await held;
        await route.continue();
      });
      const requested = page.waitForRequest((request) =>
        isHeldTile(request.url()),
      );
      await page.goto(
        `${server.origin}/webgpu/fixtures.html?scenario=streamed-surface`,
      );
      await requested;
      await page.getByText("Surface overview", { exact: true }).waitFor();
      expect(isBlue(rgb(await pixels(page), 420, 360))).toBe(false);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 420, y: 360 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground zoom 0");
      releaseHeld();
      await page.getByText("Detailed surface", { exact: true }).waitFor();
      expect(isBlue(rgb(await pixels(page), 420, 360))).toBe(true);
      await page
        .locator("#viewer canvas")
        .click({ position: { x: 420, y: 360 } });
      expect(await page.locator("#hit").textContent()).toBe("Ground zoom 1");
    } finally {
      releaseHeld();
      await page.close();
    }
  });

  it("hands shared GPU memory to a second layer and removes its draw", async () => {
    const page = await open("scenario=shared-memory");
    try {
      const frame = await settled(page);
      const [r, , b] = rgb(await pixels(page), 320, 240);
      expect(r).toBeGreaterThan(128);
      expect(b).toBeLessThan(100);
      await page.evaluate(() => {
        window.location.hash = "secondary=1";
      });
      const secondaryFrame = await settled(page, frame);
      expect(isBlue(rgb(await pixels(page), 320, 240))).toBe(true);
      await page.evaluate(() => {
        window.location.hash = "secondary=1&remove=1";
      });
      await settled(page, secondaryFrame);
      expect(rgb(await pixels(page), 320, 240)).toEqual([0, 0, 0]);
    } finally {
      await page.close();
    }
  });

  it("draws revised geometry for a patch that keeps the same ID", async () => {
    const page = await open("scenario=replacement");
    try {
      const frame = await settled(page);
      expect(isBackground(rgb(await pixels(page), 320, 240))).toBe(false);
      await page.evaluate(() => {
        window.location.hash = "height=0.5";
      });
      await settled(page, frame);
      expect(isBackground(rgb(await pixels(page), 320, 240))).toBe(true);
    } finally {
      await page.close();
    }
  });
});

describe("WebGPU scene depth", () => {
  it("keeps a surface 1 m above another in front of it from 10 km", async () => {
    const page = await open("scenario=depth");
    try {
      await settled(page);
      const image = await pixels(page);
      const cx = image.width / 2;
      const cy = image.height / 2;
      for (let dy = -6; dy <= 6; dy += 1) {
        for (let dx = -60; dx <= 60; dx += 4) {
          expect(isBlue(rgb(image, cx + dx, cy + dy))).toBe(true);
        }
      }
    } finally {
      await page.close();
    }
  });
});

/** Distance from the image center to the ellipsoid's silhouette along a direction, in f64. */
const silhouetteRadius = (camera: SceneCamera, angle: number) => {
  const frame = sceneFrame();
  const eye = sceneToEcef(frame, camera.eye);
  const radii = [WGS84_A, WGS84_A, WGS84_B];
  const hits = (r: number) => {
    const { direction } = rayThroughCssPixel(
      camera,
      VIEWPORT[0] / 2 + r * Math.cos(angle),
      VIEWPORT[1] / 2 + r * Math.sin(angle),
    );
    const d = sceneDirectionToEcef(frame, direction);
    const o = [0, 1, 2].map((c) => eye[c]! / radii[c]!);
    const v = [0, 1, 2].map((c) => d[c]! / radii[c]!);
    const a = v.reduce((s, x) => s + x * x, 0);
    const b = 2 * v.reduce((s, x, c) => s + x * o[c]!, 0);
    const k = o.reduce((s, x) => s + x * x, 0) - 1;
    return b * b - 4 * a * k >= 0;
  };
  let low = 0;
  let high = VIEWPORT[1];
  for (let i = 0; i < 40; i += 1) {
    const mid = (low + high) / 2;
    if (hits(mid)) low = mid;
    else high = mid;
  }
  return low;
};

describe("WebGPU scene at globe scale", () => {
  it("draws the whole earth with the ellipsoid's true silhouette", async () => {
    const page = await open("scenario=globe&alt=20000000");
    try {
      await settled(page);
      const image = await pixels(page);
      const camera = globeCamera(sceneFrame(), -122.4194, 37.7749, 2e7);
      for (let i = 0; i < 12; i += 1) {
        const angle = (i / 12) * 2 * Math.PI;
        let measured = 0;
        while (
          !isBackground(
            rgb(
              image,
              image.width / 2 + (measured + 1) * Math.cos(angle),
              image.height / 2 + (measured + 1) * Math.sin(angle),
            ),
          )
        ) {
          measured += 1;
        }
        expect(
          Math.abs(measured - silhouetteRadius(camera, angle)),
        ).toBeLessThanOrEqual(2);
      }
    } finally {
      await page.close();
    }
  });

  it.each(["flat", "stretch"] as const)(
    "closes the polar cap with %s shading and no holes",
    async (cap) => {
      const page = await open(
        `scenario=globe&lat=90&lon=0&alt=3000000&cap=${cap}`,
      );
      try {
        await settled(page);
        const image = await pixels(page);
        for (let r = 0; r <= 200; r += 5) {
          for (let i = 0; i < 24; i += 1) {
            const angle = (i / 24) * 2 * Math.PI;
            const color = rgb(
              image,
              image.width / 2 + r * Math.cos(angle),
              image.height / 2 + r * Math.sin(angle),
            );
            expect(isBackground(color)).toBe(false);
          }
        }
        const pole = rgb(image, image.width / 2 + 10, image.height / 2 + 10);
        const capColor = [217, 224, 235];
        const isCap = pole.every((v, c) => Math.abs(v - capColor[c]!) <= 3);
        expect(isCap).toBe(cap === "flat");
      } finally {
        await page.close();
      }
    },
  );
});

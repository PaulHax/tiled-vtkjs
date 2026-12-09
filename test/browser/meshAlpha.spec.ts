import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { Browser, Page } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { meshAlphaFixture } from "../fixtures/meshAlpha";
import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";

let browser: Browser;
let server: StaticServer;
let fixtureDirectory = "";

beforeAll(async () => {
  fixtureDirectory = await mkdtemp(resolve(tmpdir(), "mesh-alpha-browser-"));
  await build({
    build: {
      emptyOutDir: true,
      lib: {
        entry: resolve("test/browser/meshAlphaPage.mjs"),
        fileName: "meshAlphaPage",
        formats: ["es"],
      },
      outDir: fixtureDirectory,
    },
    configFile: false,
    logLevel: "silent",
  });
  await writeFile(
    resolve(fixtureDirectory, "index.html"),
    `<!doctype html><link rel="icon" href="data:,">
<style>html,body,#view{margin:0;width:96px;height:48px;overflow:hidden}</style>
<div id="view"></div><script type="module" src="meshAlphaPage.js"></script>`,
    "utf8",
  );
  server = await startStaticServer({
    "/fixture": fixtureDirectory,
    "/library": resolve("dist"),
  });
  browser = await browserFor(
    process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
      ? "headless-gpu"
      : "software",
  );
}, 60_000);

afterAll(async () => {
  await closeBrowsers();
  await server?.close();
  if (fixtureDirectory)
    await rm(fixtureDirectory, { recursive: true, force: true });
});

const routeMeshes = async (page: Page, query: string, held?: Promise<void>) => {
  const fixtures = await meshAlphaFixture(new URLSearchParams(query));
  await page.route("**/mesh-alpha/**", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
    const entry = fixtures.get(name);
    if (!entry) return route.fulfill({ status: 404 });
    if (name === "foreground.glb" && held) await held;
    return route.fulfill({
      body: entry.body,
      contentType:
        entry.kind === "json" ? "application/json" : "model/gltf-binary",
    });
  });
};
const meshAlphaUrl = (query: string) =>
  server.origin + "/fixture/index.html?" + query;
const openMeshAlpha = async (page: Page, query: string) => {
  await routeMeshes(page, query);
  await page.goto(meshAlphaUrl(query));
};

const patchMedian = (
  rgba: Uint8Array,
  width: number,
  centerX: number,
  centerY: number,
): [number, number, number] => {
  const channels = [[], [], []] as number[][];
  for (let y = centerY - 2; y <= centerY + 2; y += 1) {
    for (let x = centerX - 2; x <= centerX + 2; x += 1) {
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1)
        channels[channel]!.push(rgba[offset + channel]!);
    }
  }
  return channels.map((values) => values.sort((a, b) => a - b)[12]!) as [
    number,
    number,
    number,
  ];
};

const drawOverlayOrders = (page: Page, red: number, blue: number) =>
  page.evaluate(
    ({ red, blue }) => {
      const view = window as unknown as {
        meshAppearance(
          foreground: { overlayOrder: number },
          background: { overlayOrder: number },
        ): void;
      };
      return view.meshAppearance({ overlayOrder: red }, { overlayOrder: blue });
    },
    { red, blue },
  );

describe("vtk glTF alpha realization", () => {
  it("publishes readiness after the held foreground paints", async () => {
    const page = await browser.newPage({ viewport: { width: 96, height: 48 } });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const query = "mode=OPAQUE";
      await routeMeshes(page, query, held);
      const request = page.waitForRequest("**/mesh-alpha/foreground.glb");
      await page.goto(meshAlphaUrl(query), { waitUntil: "commit" });
      await request;
      expect(await page.locator("html").getAttribute("data-ready")).toBeNull();
      release();
      await page.locator("html[data-ready='true']").waitFor();
      const png = await page.locator("canvas").screenshot();
      const { data, info } = await sharp(png)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(patchMedian(data, info.width, 72, 24)).toEqual([255, 0, 0]);
    } finally {
      release();
      await page.close();
    }
  });

  it.each([10, 1_000])(
    "draws coplanar mesh overlays in order at %i m",
    async (distance) => {
      const page = await browser.newPage({
        viewport: { width: 96, height: 48 },
      });
      try {
        const frames = await captureWebGpuFramePixels(page, [{ x: 72, y: 24 }]);
        await openMeshAlpha(page, "mode=APPEARANCE&distance=" + distance);
        await page.locator("html[data-ready='true']").waitFor();

        await drawOverlayOrders(page, 2, 1);
        expect((await frames.read()).at(-1)?.pixels).toEqual([[255, 0, 0]]);

        await drawOverlayOrders(page, 1, 2);
        expect((await frames.read()).at(-1)?.pixels).toEqual([[0, 0, 255]]);
      } finally {
        await page.close();
      }
    },
  );

  it("keeps a marker one meter in front of an ordered mesh overlay at 300 m", async () => {
    const page = await browser.newPage({ viewport: { width: 96, height: 48 } });
    try {
      const frames = await captureWebGpuFramePixels(page, [
        { x: 48, y: 24 },
        { x: 72, y: 24 },
      ]);
      await openMeshAlpha(page, "mode=APPEARANCE&distance=300&marker=1");
      await page.locator("html[data-ready='true']").waitFor();

      const expected = [
        [0, 0, 255],
        [255, 0, 0],
      ];
      await drawOverlayOrders(page, 0, 0);
      expect((await frames.read()).at(-1)?.pixels).toEqual(expected);
      await drawOverlayOrders(page, 1, 0);
      expect((await frames.read()).at(-1)?.pixels).toEqual(expected);
    } finally {
      await page.close();
    }
  });

  it("applies live mesh opacity, texture blend, and order to coplanar layers", async () => {
    const page = await browser.newPage({ viewport: { width: 96, height: 48 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await openMeshAlpha(page, "mode=APPEARANCE");
      await page.locator("html[data-ready='true']").waitFor();
      const draw = async (options: {
        opacity?: number;
        textureBlend?: number;
        overlayOrder: number;
        untexturedLighting?: {
          ambient: number;
          diffuse: number;
          direction: [number, number, number];
        };
      }) => {
        const hit = await page.evaluate((options) => {
          const apply = (
            window as unknown as {
              meshAppearance(value: typeof options): {
                hit: { status: string } | null;
                opaque: { status: string; rayDepth?: number } | null;
                outsideOpaque?: { status: string; rayDepth?: number };
              };
            }
          ).meshAppearance;
          return apply(options);
        }, options);
        const image = await page.locator("canvas").screenshot();
        const { data, info } = await sharp(image)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        return { color: patchMedian(data, info.width, 72, 24), ...hit };
      };
      const opaque = await draw({ overlayOrder: 1 });
      expect(opaque.color[0]).toBeGreaterThan(220);
      expect(opaque.color[2]).toBeLessThan(30);
      expect(opaque.opaque?.status).toBe("hit");
      expect(opaque.outsideOpaque).toBeUndefined();
      const partial = await draw({ opacity: 0.5, overlayOrder: 1 });
      expect(partial.color[0]).toBeGreaterThan(80);
      expect(partial.color[2]).toBeGreaterThan(80);
      expect(partial.hit?.status).toBe("hit");
      expect(partial.opaque).toEqual({ status: "clear" });
      const shade = await draw({
        textureBlend: 0,
        overlayOrder: 1,
        untexturedLighting: {
          ambient: 0.25,
          diffuse: 0.65,
          direction: [0.3, 0.5, 1],
        },
      });
      expect(shade.color[0]).toBeGreaterThan(120);
      expect(shade.color[0]).toBeCloseTo(shade.color[2]);
      const hidden = await draw({ opacity: 0, overlayOrder: 1 });
      expect(hidden.color[2]).toBeGreaterThan(220);
      expect(hidden.hit?.status).not.toBe("hit");
      expect(hidden.opaque).toEqual({ status: "clear" });
      const restored = await draw({ overlayOrder: 1 });
      expect(restored.color).toEqual(opaque.color);
      expect(restored.hit?.status).toBe("hit");
      expect(restored.opaque).toEqual(opaque.opaque);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("uses authored mesh color without an explicit untextured lighting preset", async () => {
    const page = await browser.newPage({ viewport: { width: 96, height: 48 } });
    try {
      const frames = await captureWebGpuFramePixels(page, [{ x: 72, y: 24 }]);
      await openMeshAlpha(page, "mode=APPEARANCE&greenFactor=1");
      await page.locator("html[data-ready='true']").waitFor();
      const draw = (direction?: readonly [number, number, number]) =>
        page.evaluate((direction) => {
          return (
            window as unknown as {
              meshAppearance(value: {
                overlayOrder: number;
                textureBlend: number;
                untexturedLighting?: {
                  ambient: number;
                  diffuse: number;
                  direction: readonly [number, number, number];
                };
              }): void;
            }
          ).meshAppearance({
            overlayOrder: 1,
            textureBlend: 0,
            untexturedLighting: direction
              ? { ambient: 0.2, diffuse: 0.7, direction }
              : undefined,
          });
        }, direction);
      await draw();
      expect.soft((await frames.read()).at(-1)?.pixels).toEqual([[0, 255, 0]]);
      await draw([1, 0, 0]);
      const [r, g, b] = (await frames.read()).at(-1)!.pixels[0]!;
      expect.soft(r).toBeCloseTo(g!);
      expect.soft(g).toBeCloseTo(b!);
      expect.soft(r).toBeLessThan(80);
    } finally {
      await page.close();
    }
  });

  it("aligns a projective camera warp across rendered pixels and mesh picks", async () => {
    const page = await browser.newPage({ viewport: { width: 96, height: 48 } });
    try {
      await openMeshAlpha(page, "mode=WARP");
      await page.locator("html[data-ready='true']").waitFor();
      const screenshot = await page.locator("canvas").screenshot();
      const { data, info } = await sharp(screenshot)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(patchMedian(data, info.width, 55, 24)).toEqual([0, 0, 255]);
      expect(patchMedian(data, info.width, 78, 24)).toEqual([255, 0, 0]);
      const warp = JSON.parse(
        (await page.locator("html").getAttribute("data-warp")) ?? "null",
      );
      expect(warp.pixel[0]).toBeCloseTo(73.44578);
      expect(warp.pixel[1]).toEqual(24);
      expect(warp.pick.status).toBe("hit");
      expect(warp.pick.scenePoint[0]).toBeCloseTo(0.3);
      expect(warp.pick.scenePoint[1]).toBeCloseTo(0);
      expect(warp.pick.scenePoint[2]).toBeCloseTo(0);
    } finally {
      await page.close();
    }
  });

  it.each([
    {
      layers: 1,
      pixels: [
        [24, 255, 0, 0],
        [72, 177, 239, 50],
      ],
    },
    {
      layers: 4,
      pixels: [
        [12, 177, 239, 50],
        [36, 239, 50, 177],
        [60, 50, 177, 239],
        [84, 177, 50, 239],
      ],
    },
  ])(
    "projects $layers images onto their covered portions of a mesh",
    async ({ layers, pixels }) => {
      const page = await browser.newPage({
        viewport: { width: 96, height: 48 },
      });
      try {
        await openMeshAlpha(page, "mode=PROJECTED&layers=" + layers);
        await page.locator("html[data-ready='true']").waitFor();
        const image = await page.locator("canvas").screenshot();
        const { data, info } = await sharp(image)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        for (const [x, ...color] of pixels)
          expect(patchMedian(data, info.width, x!, 24)).toEqual(color);
      } finally {
        await page.close();
      }
    },
  );

  it.each(["MASK", "OPAQUE", "BLEND"] as const)(
    "renders %s with its authored pass and fragment semantics",
    async (alphaMode) => {
      const page = await browser.newPage({
        viewport: { width: 96, height: 48 },
      });
      const browserErrors: string[] = [];
      page.on("pageerror", (error) => browserErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") browserErrors.push(message.text());
      });
      try {
        await openMeshAlpha(page, `mode=${alphaMode}`);
        try {
          await page
            .locator("html[data-ready='true']")
            .waitFor({ timeout: 10_000 });
        } catch (error) {
          throw new Error(
            `Mesh alpha fixture did not initialize:\n${browserErrors.join("\n")}`,
            { cause: error },
          );
        }

        const image = await page.locator("canvas").screenshot();
        const adapterErrors = JSON.parse(
          (await page.locator("html").getAttribute("data-adapter-errors")) ??
            "null",
        );
        const decoded = await sharp(image)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const left = patchMedian(
          new Uint8Array(decoded.data),
          decoded.info.width,
          24,
          24,
        );
        const right = patchMedian(
          new Uint8Array(decoded.data),
          decoded.info.width,
          72,
          24,
        );

        expect(browserErrors).toEqual([]);
        expect(adapterErrors).toEqual([]);

        const depths = JSON.parse(
          (await page.locator("html").getAttribute("data-opaque-depth")) ??
            "null",
        );
        const frontDepth = Math.hypot(3, 1);
        const backDepth = frontDepth * (3.2 / 3);
        for (const hit of depths) expect(hit.status).toBe("hit");
        expect(depths[0].rayDepth).toBeCloseTo(
          alphaMode === "OPAQUE" ? frontDepth : backDepth,
        );
        expect(depths[1].rayDepth).toBeCloseTo(
          alphaMode === "BLEND" ? backDepth : frontDepth,
        );

        if (alphaMode === "MASK") {
          expect(left[2]).toBeGreaterThan(220);
          expect(left[0]).toBeLessThan(30);
        } else if (alphaMode === "OPAQUE") {
          expect(left[0]).toBeGreaterThan(220);
          expect(left[2]).toBeLessThan(30);
        } else {
          expect(left[0]).toBeGreaterThan(35);
          expect(left[2]).toBeGreaterThan(100);
        }
        expect(right[0]).toBeGreaterThan(220);
        expect(right[2]).toBeLessThan(30);
      } finally {
        await page.close();
      }
    },
  );

  it.each([
    { vertexAlpha: "zero", cutoff: 0 },
    { vertexAlpha: "zero", cutoff: 0.5 },
    { vertexAlpha: "quantized", cutoff: 0.499 },
    { vertexAlpha: "quantized", cutoff: 0.5 },
    { vertexAlpha: "quantized", cutoff: 0.501 },
  ])(
    "matches MASK pixels, picks, and occlusion for $vertexAlpha vertex alpha at cutoff $cutoff",
    async ({ vertexAlpha, cutoff }) => {
      const page = await browser.newPage({
        viewport: { width: 96, height: 48 },
      });
      const browserErrors: string[] = [];
      page.on("pageerror", (error) => browserErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") browserErrors.push(message.text());
      });
      try {
        await openMeshAlpha(
          page,
          `mode=VERTEX_MASK&vertexAlpha=${vertexAlpha}&cutoff=${cutoff}`,
        );
        await page
          .locator("html[data-ready='true']")
          .waitFor({ timeout: 10_000 });
        const image = await page.locator("canvas").screenshot();
        const decoded = await sharp(image)
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        const left = patchMedian(
          new Uint8Array(decoded.data),
          decoded.info.width,
          24,
          24,
        );
        const right = patchMedian(
          new Uint8Array(decoded.data),
          decoded.info.width,
          72,
          24,
        );
        const adapterErrors = JSON.parse(
          (await page.locator("html").getAttribute("data-adapter-errors")) ??
            "null",
        );
        const picks = JSON.parse(
          (await page.locator("html").getAttribute("data-picks")) ?? "null",
        );
        const occlusion = JSON.parse(
          (await page.locator("html").getAttribute("data-occlusion")) ?? "null",
        );
        expect(browserErrors).toEqual([]);
        expect(adapterErrors).toEqual([]);
        // The factor is applied before VTK rounds vertex alpha to bytes:
        // 0.4999 becomes 127/255, and 0.5001 becomes 128/255.
        if (cutoff === 0) {
          expect(left[0]).toBeGreaterThan(220);
          expect(left[2]).toBeLessThan(30);
        } else {
          expect(left[2]).toBeGreaterThan(220);
          expect(left[0]).toBeLessThan(30);
        }
        expect(right[0]).toBeGreaterThan(220);
        expect(right[2]).toBeLessThan(30);
        expect(picks[0].status).toBe("hit");
        expect(picks[0].scenePoint[2]).toBeCloseTo(cutoff === 0 ? 0 : -0.2);
        expect(picks[1].status).toBe("hit");
        expect(picks[1].scenePoint[2]).toBeCloseTo(0);
        expect(occlusion).toEqual(
          picks.map((pick: { rayDepth: number }) => ({
            status: "hit",
            rayDepth: pick.rayDepth,
          })),
        );
      } finally {
        await page.close();
      }
    },
  );

  it("renders KHR_materials_unlit under a light that leaves the equivalent lit primitive dark", async () => {
    const page = await browser.newPage({ viewport: { width: 96, height: 48 } });
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors.push(message.text());
    });
    try {
      await openMeshAlpha(page, `mode=UNLIT`);
      await page
        .locator("html[data-ready='true']")
        .waitFor({ timeout: 10_000 });
      const image = await page.locator("canvas").screenshot();
      const adapterErrors = JSON.parse(
        (await page.locator("html").getAttribute("data-adapter-errors")) ??
          "null",
      );
      const decoded = await sharp(image)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const left = patchMedian(
        new Uint8Array(decoded.data),
        decoded.info.width,
        24,
        24,
      );
      const right = patchMedian(
        new Uint8Array(decoded.data),
        decoded.info.width,
        72,
        24,
      );

      expect(browserErrors).toEqual([]);
      expect(adapterErrors).toEqual([]);
      expect(left[0]).toBeGreaterThan(220);
      expect(left[1]).toBeLessThan(30);
      expect(left[2]).toBeLessThan(30);
      expect(right[0]).toBeLessThan(30);
      expect(right[1]).toBeLessThan(30);
      expect(right[2]).toBeLessThan(30);
    } finally {
      await page.close();
    }
  });
});

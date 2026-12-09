import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { build } from "vite";
import { expect, it } from "vitest";

import {
  terrainCoverageFixture,
  terrainFootprintFixture,
  terrainOpacityFixture,
} from "../fixtures/tilesetJson";
import { launchHeadlessGpu } from "../reference-viewers/headless-gpu.mjs";
import { startStaticServer } from "./server";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";
import { captureSampledTextureLimits } from "./webgpuTextureBudget";

const fixtures = [
  "plain",
  "backdropGround",
  "defaultGround",
  "grazingGround",
  "region",
  "projection",
  "closedProjectionFrame",
  "zeroSizeProjection",
  "coverage",
  "footprintMesh",
  "footprintSplat",
  "coverageOpacity",
  "textureBudget16",
  "textureBudgetNative",
] as const;

it.each(fixtures)(
  "renders the scene and applies the %s fixture",
  async (fixture) => {
    const region = fixture === "region";
    const groundDepth =
      fixture === "backdropGround" || fixture === "defaultGround";
    const projectionSource =
      fixture === "closedProjectionFrame" || fixture === "zeroSizeProjection";
    const coverageOpacity = fixture === "coverageOpacity";
    const textureBudget =
      fixture === "textureBudget16" || fixture === "textureBudgetNative";
    const footprint =
      fixture === "footprintMesh"
        ? "mesh"
        : fixture === "footprintSplat"
          ? "splat"
          : undefined;
    const directory = await mkdtemp(resolve(tmpdir(), "streaming-scene-"));
    try {
      await build({
        base: "./",
        configFile: false,
        logLevel: "silent",
        build: {
          outDir: directory,
          lib: {
            entry: resolve("test/browser/streamingScenePage.mjs"),
            fileName: "fixture",
            formats: ["es"],
          },
        },
      });
      await writeFile(
        resolve(directory, "index.html"),
        `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:128px;height:128px}</style>
<main><canvas></canvas></main><output></output><button>Hide imagery</button><button data-west>Look west</button>
<button data-project>Project</button><button data-update>Update</button><button data-release>Release</button>
<button data-graze>Cover grazing view</button><button data-wheel>Wheel to splats</button>
<button data-half-opacity>Half opacity</button><button data-full-opacity>Full opacity</button>
<button data-measure-wheel>Measure wheel result</button><output data-ground-result></output>
<script type="module" src="fixture.js"></script>`,
      );
      const server = await startStaticServer({
        "/fixture": directory,
        "/library": resolve("dist"),
      });
      let closeGpu: (() => Promise<void>) | undefined;
      let browser: Browser | undefined;
      try {
        const hardware = process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1";
        const gpu = hardware ? await launchHeadlessGpu(chromium) : undefined;
        closeGpu = gpu?.close;
        const launched: Browser =
          gpu?.browser ??
          (await chromium.launch({
            headless: true,
            args: [
              "--enable-unsafe-webgpu",
              "--enable-features=Vulkan",
              "--use-vulkan=swiftshader",
              "--use-webgpu-adapter=swiftshader",
              "--enable-unsafe-swiftshader",
              "--use-angle=swiftshader",
            ],
          }));
        browser = launched;
        const page = await launched.newPage({
          viewport: {
            width: 128,
            height:
              footprint || coverageOpacity || textureBudget || projectionSource
                ? 420
                : 156,
          },
        });
        const footprintFrames = footprint
          ? await captureWebGpuFramePixels(page, [
              { x: 64, y: 64 },
              { x: 116, y: 64 },
              { x: 79, y: 49 },
            ])
          : undefined;
        const grazingFrames =
          fixture === "grazingGround"
            ? await captureWebGpuFramePixels(page, [{ x: 63, y: 63 }])
            : undefined;
        const projectionFrames = projectionSource
          ? await captureWebGpuFramePixels(page, [{ x: 63, y: 63 }])
          : undefined;
        const readTextureLimits = textureBudget
          ? await captureSampledTextureLimits(
              page,
              fixture === "textureBudget16",
            )
          : undefined;
        const tile = await sharp({
          create: {
            width: 1,
            height: 1,
            channels: 3,
            background: { r: 32, g: 220, b: 96 },
          },
        })
          .png()
          .toBuffer();
        await page.route("**/imagery/**", (route) =>
          route.fulfill({
            body: tile,
            contentType: "image/png",
          }),
        );
        const elevation = await sharp({
          create: {
            width: 1,
            height: 1,
            channels: 4,
            background: { r: 128, g: footprint ? 0 : 100, b: 0, alpha: 1 },
          },
        })
          .png()
          .toBuffer();
        const outside: string[] = [];
        await page.route("**/terrain/**", (route) => {
          const segments = new URL(route.request().url()).pathname.split("/");
          const z = Number(segments[2]);
          const x = Number(segments[3]);
          if (z > 0 && x < 2 ** (z - 1)) outside.push(segments.join("/"));
          return route.fulfill({ body: elevation, contentType: "image/png" });
        });
        if (
          fixture === "coverage" ||
          groundDepth ||
          footprint ||
          coverageOpacity ||
          textureBudget
        ) {
          const tiles = footprint
            ? terrainFootprintFixture(footprint)
            : coverageOpacity
              ? terrainOpacityFixture()
              : terrainCoverageFixture();
          await page.route("**/replacement/**", (route) => {
            const key = new URL(route.request().url()).pathname
              .split("/")
              .at(-1)!;
            const tile = tiles.get(key);
            if (!tile) return route.fulfill({ status: 404 });
            return route.fulfill({
              body: tile.body,
              contentType:
                tile.kind === "json" ? "application/json" : "model/gltf-binary",
            });
          });
        }
        await page.goto(
          `${server.origin}/fixture/index.html${fixture === "plain" ? "" : "?" + fixture + "=1"}`,
        );
        await page
          .locator("body:is([data-ready],[data-error])")
          .waitFor({ state: "attached" });
        expect(
          await page.locator("body").getAttribute("data-error"),
        ).toBeNull();
        expect(await page.locator("body").getAttribute("data-ready")).toBe(
          "true",
        );
        const credits = page
          .locator("output")
          .filter({ hasText: "Fixture imagery" });
        if (grazingFrames) {
          await grazingFrames.waitFor([[32, 220, 96]]);
          return;
        }
        await credits.waitFor();
        if (groundDepth) {
          if (hardware) {
            const renderer = await page.evaluate(() => {
              const gl = document.createElement("canvas").getContext("webgl2");
              const debug = gl?.getExtension("WEBGL_debug_renderer_info");
              return debug
                ? String(gl?.getParameter(debug.UNMASKED_RENDERER_WEBGL))
                : "";
            });
            expect(renderer).toMatch(/NVIDIA RTX 3000 Ada/i);
            expect(renderer).not.toMatch(/SwiftShader|llvmpipe/i);
            console.info("Hardware renderer:", renderer);
          }
          const png = await page.locator("canvas").screenshot();
          const center = await sharp(png)
            .extract({ left: 64, top: 64, width: 1, height: 1 })
            .removeAlpha()
            .raw()
            .toBuffer();
          expect([...center]).toEqual(
            fixture === "backdropGround" ? [255, 0, 0] : [32, 220, 96],
          );
          return;
        }
        if (textureBudget)
          await credits
            .filter({ hasText: "Second imagery" })
            .filter({ hasText: "Third imagery" })
            .waitFor();
        const screenshot = await page.locator("canvas").screenshot();
        const color = await sharp(screenshot)
          .extract({ left: 63, top: 63, width: 1, height: 1 })
          .removeAlpha()
          .raw()
          .toBuffer();
        expect([...color]).toEqual([32, 220, 96]);
        if (fixture === "coverage") {
          for (const [name, stage, left, covered] of [
            ["Project", "plain", 34, [32, 220, 96]],
            ["Update", "covered", 34, [255, 0, 0]],
            ["Look west", "panned", 15, [255, 0, 0]],
            ["Release", "removed", 15, [32, 220, 96]],
          ] as const) {
            await page.getByRole("button", { name, exact: true }).click();
            await page
              .locator("body[data-replacement='" + stage + "']")
              .waitFor({ state: "attached" });
            const image = await page.locator("canvas").screenshot();
            const pixel = (x: number) =>
              sharp(image)
                .extract({ left: x, top: 64, width: 1, height: 1 })
                .removeAlpha()
                .raw()
                .toBuffer();
            expect([...(await pixel(left))]).toEqual(covered);
            expect([...(await pixel(95))]).toEqual([32, 220, 96]);
          }
        }
        if (footprintFrames) {
          const paint = async (button: string, stage: string) => {
            await page
              .getByRole("button", { name: button, exact: true })
              .click();
            await page
              .locator(`body:is([data-footprint="${stage}"],[data-error])`)
              .waitFor({ state: "attached" });
            expect(
              await page.locator("body").getAttribute("data-error"),
            ).toBeNull();
            const frame = (await footprintFrames.read()).at(-1);
            expect(frame, "submitted canvas after " + stage).toBeDefined();
            return {
              inside: frame!.pixels[0]!,
              outside: frame!.pixels[1]!,
              perimeter: frame!.pixels[2]!,
            };
          };
          const readGround = async () => {
            await page.locator("canvas").click({ position: { x: 64, y: 64 } });
            return JSON.parse(
              (await page.locator("[data-ground-result]").textContent())!,
            ) as { inside?: number; outside?: number; perimeter?: number };
          };
          const baseline = await paint("Project", "plain-overhead");
          const plainGround = await readGround();
          const covered = await paint("Update", "covered-overhead");
          const coveredGround = await readGround();
          expect.soft(plainGround.inside).toBeCloseTo(5, 1);
          expect
            .soft(coveredGround.inside, "hidden ground pick")
            .toBeUndefined();
          expect.soft(coveredGround.outside).toBeCloseTo(0, 1);
          if (footprint === "splat") {
            expect
              .soft(
                coveredGround.perimeter,
                "visible terrain inside the splat box",
              )
              .toBeGreaterThan(4.5);
            expect.soft(covered.perimeter).toEqual([32, 220, 96]);
          }
          const grazing = await paint("Look west", "plain-grazing");
          const protectedRidge = await paint(
            "Cover grazing view",
            "covered-grazing",
          );
          let wheel: typeof covered | undefined;
          if (footprint === "splat") {
            await paint("Wheel to splats", "wheel-ready");
            const canvas = page.locator("canvas");
            await canvas.scrollIntoViewIfNeeded();
            const bounds = (await canvas.boundingBox())!;
            await page.mouse.move(bounds.x + 64, bounds.y + 64);
            for (let step = 0; step < 72; step++)
              await page.mouse.wheel(0, -40);
            await page
              .getByRole("button", { name: "Measure wheel result" })
              .click();
            await page.locator('body[data-footprint="wheeled"]').waitFor();
            const frame = (await footprintFrames.read()).at(-1)!;
            wheel = {
              inside: frame.pixels[0]!,
              outside: frame.pixels[1]!,
              perimeter: frame.pixels[2]!,
            };
          }
          const wheelResult = wheel
            ? JSON.parse(
                (await page.locator("body").getAttribute("data-wheel-result"))!,
              )
            : undefined;
          const restored = await paint("Release", "restored");
          const green = [32, 220, 96];
          const expectRed = ([r, g, b]: readonly number[]) => {
            expect.soft(r).toBeGreaterThan(175);
            expect.soft(r! - g!).toBeGreaterThan(100);
            expect.soft(r! - b!).toBeGreaterThan(100);
          };
          expect
            .soft(baseline.inside, "terrain hides content above the site")
            .toEqual(green);
          expect.soft(baseline.outside).toEqual(green);
          if (footprint === "mesh")
            expect.soft(covered.inside).toEqual([255, 0, 0]);
          else expectRed(covered.inside);
          expect
            .soft(covered.outside, "terrain beyond the footprint")
            .toEqual(green);
          expect
            .soft(grazing.inside, "raised terrain ridge with coverage off")
            .toEqual(green);
          expect
            .soft(
              protectedRidge.inside,
              "raised terrain ridge with coverage on",
            )
            .toEqual(green);
          expect.soft(restored.inside).toEqual(green);
          expect.soft(restored.outside).toEqual(green);
          if (wheel && wheelResult) {
            expectRed(wheel.inside);
            expect
              .soft(wheelResult.height, "eye above the 3-sigma splat extent")
              .toBeGreaterThan(4.6);
            expect
              .soft(wheelResult.height, "eye below hidden terrain")
              .toBeLessThan(4.99);
            expect
              .soft(wheelResult.hit?.[2], "wheel center still picks the splats")
              .toBeCloseTo(4, 1);
          }
        }
        if (readTextureLimits) {
          await page
            .getByRole("button", { name: "Project", exact: true })
            .click();
          await page
            .locator('body:is([data-texture-budget="painted"],[data-error])')
            .waitFor({ state: "attached" });
          expect(
            await page.locator("body").getAttribute("data-error"),
          ).toBeNull();
          const png = await page.locator("canvas").screenshot();
          const samples = [
            { x: 22, y: 45, rgb: [236, 54, 66], name: "projector 1" },
            { x: 50, y: 45, rgb: [242, 190, 41], name: "projector 2" },
            { x: 78, y: 45, rgb: [58, 139, 232], name: "projector 3" },
            { x: 106, y: 45, rgb: [177, 60, 200], name: "projector 4" },
            { x: 64, y: 96, rgb: [255, 0, 0], name: "terrain replacement" },
            { x: 100, y: 105, rgb: [32, 220, 96], name: "uncovered raster" },
          ];
          for (const { x, y, rgb, name } of samples) {
            const pixel = await sharp(png)
              .extract({ left: x, top: y, width: 1, height: 1 })
              .removeAlpha()
              .raw()
              .toBuffer();
            expect.soft([...pixel], name).toEqual(rgb);
          }
          const limits = await readTextureLimits();
          expect(limits).toBeDefined();
          if (fixture === "textureBudget16") {
            expect(limits?.device).toBe(16);
            expect
              .soft(
                await page
                  .locator('[data-role="texture-notice"]')
                  .textContent(),
              )
              .toMatch(/raster pages.*12.*11/i);
          } else if (limits && limits.adapter > 16) {
            expect(limits.requested).toBeGreaterThanOrEqual(
              Math.min(21, limits.adapter),
            );
            expect(limits.device).toBeGreaterThanOrEqual(limits.requested);
          }
        }
        if (coverageOpacity) {
          const paint = async (button: string, stage: string) => {
            await page
              .getByRole("button", { name: button, exact: true })
              .click();
            await page
              .locator(
                `body:is([data-coverage-opacity="${stage}"],[data-error])`,
              )
              .waitFor({ state: "attached" });
            expect(
              await page.locator("body").getAttribute("data-error"),
            ).toBeNull();
            const png = await page.locator("canvas").screenshot();
            return Promise.all(
              [39, 64, 95].map(async (left) => [
                ...(await sharp(png)
                  .extract({ left, top: 64, width: 1, height: 1 })
                  .removeAlpha()
                  .raw()
                  .toBuffer()),
              ]),
            );
          };
          const [plain, covered, faded, opaqueAgain, released] = [
            await paint("Project", "plain"),
            await paint("Update", "covered"),
            await paint("Half opacity", "half"),
            await paint("Full opacity", "opaque-again"),
            await paint("Release", "released"),
          ];
          const green = [32, 220, 96];
          const red = [255, 0, 0];
          expect(plain[0]).toEqual(green);
          expect(plain[1]).toEqual(red);
          expect(plain[2]![0]).toBeGreaterThan(80);
          expect(plain[2]![1]).toBeGreaterThan(80);

          expect
            .soft(covered[0], "opaque replacement below terrain")
            .toEqual(red);
          expect.soft(covered[1]).toEqual(red);
          expect
            .soft(covered[2], "authored BLEND over terrain")
            .toEqual(plain[2]);

          expect
            .soft(faded[0], "restored terrain over lower mesh")
            .toEqual(green);
          expect
            .soft(faded[1], "member opacity blends over terrain")
            .toEqual(plain[2]);
          expect.soft(opaqueAgain).toEqual([red, red, plain[2]]);
          expect.soft(released).toEqual([green, green, green]);
        }
        if (fixture === "projection") {
          for (const [index, name, expected] of [
            [1, "Project", [239, 47, 50]],
            [2, "Update", [13, 77, 229]],
            [3, "Release", [32, 220, 96]],
          ] as const) {
            await page.getByRole("button", { name, exact: true }).click();
            await page
              .locator("body[data-projection='" + index + "']")
              .waitFor({ state: "attached" });
            const image = await page.locator("canvas").screenshot();
            const center = await sharp(image)
              .extract({ left: 63, top: 63, width: 1, height: 1 })
              .removeAlpha()
              .raw()
              .toBuffer();
            expect([...center]).toEqual(expected);
          }
        }
        if (projectionFrames) {
          await page
            .getByRole("button", { name: "Project", exact: true })
            .click();
          await page
            .locator("body[data-projection='1']")
            .waitFor({ state: "attached" });
          const first = (await projectionFrames.read()).at(-1)?.pixels[0];
          expect(first).toEqual([239, 47, 50]);

          await page
            .getByRole("button", { name: "Update", exact: true })
            .click();
          await page
            .locator("body[data-projection='2']")
            .waitFor({ state: "attached" });
          const updated = (await projectionFrames.read()).at(-1)?.pixels[0];
          const error = await page.getByRole("alert").textContent();
          if (fixture === "closedProjectionFrame") {
            expect(updated).toEqual([13, 77, 229]);
            expect(error).toBe("");
          } else {
            expect
              .soft(updated, "the last valid drape remains visible")
              .toEqual(first);
            expect
              .soft(error?.trim(), "the invalid source is reported")
              .toBeTruthy();
          }
        }
        if (region) {
          await page.getByRole("button", { name: "Look west" }).click();
          await page
            .locator("body[data-west='true']")
            .waitFor({ state: "attached" });
          expect(outside).toEqual([]);
        }
        await page.getByRole("button", { name: "Hide imagery" }).click();
        await credits.waitFor({ state: "hidden" });
      } finally {
        if (closeGpu) await closeGpu();
        else await browser?.close();
        await server.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

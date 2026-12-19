import { resolve } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  terrainCoverageFixture,
  terrainFootprintFixture,
  terrainOpacityFixture,
  terrainSplatFieldFixture,
} from "../fixtures/tilesetJson";
import { openFixturePage, type FixturePage } from "./fixturePage";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";
import { captureSampledTextureLimits } from "./webgpuTextureBudget";

let servedFixture: FixturePage | undefined;

beforeAll(async () => {
  servedFixture = await openFixturePage({
    name: "streaming-scene",
    entry: "test/browser/streamingScenePage.ts",
    html: {
      "index.html": `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:128px;height:128px}</style>
<main><canvas></canvas></main><output></output><button>Hide imagery</button><button data-west>Look west</button>
<button data-project>Project</button><button data-update>Update</button><button data-release>Release</button>
<button data-graze>Cover grazing view</button><button data-wheel>Wheel to splats</button>
<button data-half-opacity>Half opacity</button><button data-full-opacity>Full opacity</button>
<button data-measure-wheel>Measure wheel result</button><output data-ground-result></output>
<script type="module" src="fixture.js"></script>`,
    },
    mounts: { "/library": resolve("dist") },
  });
});

afterAll(() => servedFixture?.close());

const fixtures = [
  "plain",
  "backdropGround",
  "closeBackdropGround",
  "defaultGround",
  "fadedGround",
  "grazingGround",
  "region",
  "recoverElevation",
  "partialElevation",
  "projection",
  "closedProjectionFrame",
  "zeroSizeProjection",
  "coverage",
  "footprintMesh",
  "footprintSplat",
  "footprintSplatField",
  "coverageOpacity",
  "textureBudget16",
  "textureBudgetNative",
] as const;

it.each(fixtures)(
  "renders the scene and applies the %s fixture",
  async (sample) => {
    const region = sample === "region";
    const backgroundColor =
      sample === "backdropGround" || sample === "closeBackdropGround";
    const groundDepth =
      sample === "fadedGround" || backgroundColor || sample === "defaultGround";
    const projectionSource =
      sample === "closedProjectionFrame" || sample === "zeroSizeProjection";
    const coverageOpacity = sample === "coverageOpacity";
    const textureBudget =
      sample === "textureBudget16" || sample === "textureBudgetNative";
    const probeSplatGrid = sample === "footprintSplatField";
    const projectedFootprint =
      sample === "footprintMesh"
        ? "mesh"
        : sample === "footprintSplat" || probeSplatGrid
          ? "splat"
          : undefined;
    const probes = probeSplatGrid
      ? Array.from({ length: 121 }, (_, index) => ({
          x: 54 + (index % 11) * 2,
          y: 54 + Math.floor(index / 11) * 2,
        }))
      : projectedFootprint
        ? [
            { x: 64, y: 64 },
            { x: 116, y: 64 },
            { x: 79, y: 49 },
          ]
        : undefined;
    const useHardware = process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1";
    const tab = await servedFixture!.browser.newPage({
      viewport: {
        width: 128,
        height:
          projectedFootprint ||
          coverageOpacity ||
          textureBudget ||
          projectionSource
            ? 420
            : 156,
      },
    });
    try {
      const footprintFrames = probes
        ? await captureWebGpuFramePixels(tab, probes)
        : undefined;
      const obliqueFrames =
        sample === "grazingGround"
          ? await captureWebGpuFramePixels(tab, [{ x: 63, y: 63 }])
          : undefined;
      const projectedFrames = projectionSource
        ? await captureWebGpuFramePixels(tab, [{ x: 63, y: 63 }])
        : undefined;
      const getTextureLimits = textureBudget
        ? await captureSampledTextureLimits(tab, sample === "textureBudget16")
        : undefined;
      const mapTile = await sharp({
        create: {
          width: 1,
          height: 1,
          channels: 3,
          background: { r: 32, g: 220, b: 96 },
        },
      })
        .png()
        .toBuffer();
      await tab.route("**/imagery/**", (intercept) =>
        intercept.fulfill({
          body: mapTile,
          contentType: "image/png",
        }),
      );
      const terrainSize = sample === "partialElevation" ? 2 : 1;
      const groundHeight = await sharp({
        create: {
          width: terrainSize,
          height: terrainSize,
          channels: 4,
          background: {
            r: 128,
            g: projectedFootprint ? 0 : 100,
            b: 0,
            alpha: 1,
          },
        },
      })
        .png()
        .toBuffer();
      const outOfBounds: string[] = [];
      const incomplete = new Set<string>();
      const missing =
        sample === "recoverElevation"
          ? await sharp({
              create: {
                width: 1,
                height: 1,
                channels: 4,
                background: { r: 0, g: 0, b: 0, alpha: 0 },
              },
            })
              .png()
              .toBuffer()
          : undefined;
      await tab.route("**/terrain/**", (intercept) => {
        const url = intercept.request().url();
        if (missing && !incomplete.has(url)) {
          incomplete.add(url);
          return intercept.fulfill({
            body: missing,
            contentType: "image/png",
            headers: { "Retry-After": "1", "Cache-Control": "no-store" },
          });
        }
        const edges = new URL(url).pathname.split("/");
        const z = Number(edges[2]);
        const x = Number(edges[3]);
        if (z > 0 && x < 2 ** (z - 1)) outOfBounds.push(edges.join("/"));
        return intercept.fulfill({
          body: groundHeight,
          contentType: "image/png",
        });
      });
      if (
        sample === "coverage" ||
        groundDepth ||
        projectedFootprint ||
        coverageOpacity ||
        textureBudget
      ) {
        const tiles = probeSplatGrid
          ? terrainSplatFieldFixture()
          : projectedFootprint
            ? terrainFootprintFixture(projectedFootprint)
            : coverageOpacity
              ? terrainOpacityFixture()
              : terrainCoverageFixture();
        await tab.route("**/replacement/**", (intercept) => {
          const keyName = new URL(intercept.request().url()).pathname
            .split("/")
            .at(-1)!;
          const mapTile = tiles.get(keyName);
          if (!mapTile) return intercept.fulfill({ status: 404 });
          return intercept.fulfill({
            body: mapTile.body,
            contentType:
              mapTile.kind === "json"
                ? "application/json"
                : "model/gltf-binary",
          });
        });
      }
      await tab.goto(
        servedFixture!.url(
          `index.html${sample === "plain" ? "" : "?" + sample + "=1"}`,
        ),
      );
      await tab
        .locator("body:is([data-ready],[data-error])")
        .waitFor({ state: "attached" });
      expect(await tab.locator("body").getAttribute("data-error")).toBeNull();
      expect(await tab.locator("body").getAttribute("data-ready")).toBe("true");
      const attributions = tab
        .locator("output")
        .filter({ hasText: "Fixture imagery" });
      if (obliqueFrames) {
        await obliqueFrames.waitFor([[32, 220, 96]]);
        return;
      }
      await attributions.waitFor();
      if (groundDepth) {
        if (useHardware) {
          const sceneRenderer = await tab.evaluate(() => {
            const webgl = document.createElement("canvas").getContext("webgl2");
            const debugInfo = webgl?.getExtension("WEBGL_debug_renderer_info");
            return debugInfo
              ? String(webgl?.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL))
              : "";
          });
          expect(sceneRenderer).toMatch(/NVIDIA RTX 3000 Ada/i);
          expect(sceneRenderer).not.toMatch(/SwiftShader|llvmpipe/i);
          console.info("Hardware renderer:", sceneRenderer);
        }
        if (sample === "fadedGround") {
          for (const opacity of [0.1, 0.5, 0, 1]) {
            await tab
              .getByRole("button", { name: "Terrain " + opacity, exact: true })
              .click();
            await tab
              .locator(`body[data-opacity="${opacity}"]`)
              .waitFor({ state: "attached" });
            const pixels = await sharp(await tab.locator("canvas").screenshot())
              .extract({ left: 58, top: 58, width: 12, height: 12 })
              .removeAlpha()
              .raw()
              .toBuffer();
            // A dithered image can match the mean while every pixel is wrong.
            const expected = [255 - 223 * opacity, 220 * opacity, 96 * opacity];
            const errors = Array.from(pixels, (v, i) =>
              Math.abs(v - expected[i % 3]!),
            );
            expect(
              Math.max(...errors),
              "opacity " + opacity,
            ).toBeLessThanOrEqual(2);
          }
          return;
        }
        const encodedImage = await tab.locator("canvas").screenshot();
        const midpoint = await sharp(encodedImage)
          .extract({ left: 64, top: 64, width: 1, height: 1 })
          .removeAlpha()
          .raw()
          .toBuffer();
        expect([...midpoint]).toEqual(
          backgroundColor ? [255, 0, 0] : [32, 220, 96],
        );
        return;
      }
      if (textureBudget)
        await attributions
          .filter({ hasText: "Second imagery" })
          .filter({ hasText: "Third imagery" })
          .waitFor();
      const screenshot = await tab.locator("canvas").screenshot();
      const shade = await sharp(screenshot)
        .extract({ left: 63, top: 63, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      expect([...shade]).toEqual([32, 220, 96]);
      if (sample === "coverage") {
        for (const [fieldName, stage, left, covered] of [
          ["Project", "plain", 34, [32, 220, 96]],
          ["Update", "covered", 34, [255, 0, 0]],
          ["Look west", "panned", 15, [255, 0, 0]],
          ["Release", "removed", 15, [32, 220, 96]],
        ] as const) {
          await tab
            .getByRole("button", { name: fieldName, exact: true })
            .click();
          await tab
            .locator("body[data-replacement='" + stage + "']")
            .waitFor({ state: "attached" });
          const bitmap = await tab.locator("canvas").screenshot();
          const pixel = (pixelX: number) =>
            sharp(bitmap)
              .extract({ left: pixelX, top: 64, width: 1, height: 1 })
              .removeAlpha()
              .raw()
              .toBuffer();
          expect([...(await pixel(left))]).toEqual(covered);
          expect([...(await pixel(95))]).toEqual([32, 220, 96]);
        }
      }
      if (footprintFrames && probeSplatGrid) {
        await tab.getByRole("button", { name: "Update", exact: true }).click();
        await tab
          .locator('body:is([data-footprint="covered-overhead"],[data-error])')
          .waitFor({ state: "attached" });
        expect(await tab.locator("body").getAttribute("data-error")).toBeNull();
        const frameState = (await footprintFrames.read()).at(-1);
        expect(frameState, "submitted canvas after covering").toBeDefined();
        const terrain = frameState!.pixels.flatMap((pixel, itemIndex) =>
          pixel[1]! > pixel[0]! ? [probes![itemIndex]] : [],
        );
        expect(terrain, "terrain pixels inside the splats").toEqual([]);
        return;
      }
      if (footprintFrames) {
        const paintSpec = async (button: string, stage: string) => {
          await tab.getByRole("button", { name: button, exact: true }).click();
          await tab
            .locator(`body:is([data-footprint="${stage}"],[data-error])`)
            .waitFor({ state: "attached" });
          expect(
            await tab.locator("body").getAttribute("data-error"),
          ).toBeNull();
          const frameState = (await footprintFrames.read()).at(-1);
          expect(frameState, "submitted canvas after " + stage).toBeDefined();
          return {
            inside: frameState!.pixels[0]!,
            outside: frameState!.pixels[1]!,
            perimeter: frameState!.pixels[2]!,
          };
        };
        const sampleGround = async () => {
          await tab.locator("canvas").click({ position: { x: 64, y: 64 } });
          return JSON.parse(
            (await tab.locator("[data-ground-result]").textContent())!,
          ) as { inside?: number; outside?: number; perimeter?: number };
        };
        const baseline = await paintSpec("Project", "plain-overhead");
        const bareTerrain = await sampleGround();
        const coverage = await paintSpec("Update", "covered-overhead");
        const occludedTerrain = await sampleGround();
        expect.soft(bareTerrain.inside).toBeCloseTo(5, 1);
        expect
          .soft(occludedTerrain.inside, "hidden ground pick")
          .toBeUndefined();
        expect.soft(occludedTerrain.outside).toBeCloseTo(0, 1);
        if (projectedFootprint === "splat") {
          expect
            .soft(
              occludedTerrain.perimeter,
              "visible ground inside the splat bounds",
            )
            .toBeGreaterThan(4.5);
          expect.soft(coverage.perimeter).toEqual([32, 220, 96]);
        }
        const grazing = await paintSpec("Look west", "plain-grazing");
        const protectedRidge = await paintSpec(
          "Cover grazing view",
          "covered-grazing",
        );
        let wheel: typeof coverage | undefined;
        if (projectedFootprint === "splat") {
          await paintSpec("Wheel to splats", "wheel-ready");
          const renderCanvas = tab.locator("canvas");
          await renderCanvas.scrollIntoViewIfNeeded();
          const extent = (await renderCanvas.boundingBox())!;
          await tab.mouse.move(extent.x + 64, extent.y + 64);
          for (let step = 0; step < 72; step++) await tab.mouse.wheel(0, -40);
          await tab
            .getByRole("button", { name: "Measure wheel result" })
            .click();
          await tab.locator('body[data-footprint="wheeled"]').waitFor();
          const frameState = (await footprintFrames.read()).at(-1)!;
          wheel = {
            inside: frameState.pixels[0]!,
            outside: frameState.pixels[1]!,
            perimeter: frameState.pixels[2]!,
          };
        }
        const zoomResult = wheel
          ? JSON.parse(
              (await tab.locator("body").getAttribute("data-wheel-result"))!,
            )
          : undefined;
        const restored = await paintSpec("Release", "restored");
        const green = [32, 220, 96];
        const expectRed = ([r, g, second]: readonly number[]) => {
          expect.soft(r).toBeGreaterThan(175);
          expect.soft(r! - g!).toBeGreaterThan(100);
          expect.soft(r! - second!).toBeGreaterThan(100);
        };
        expect
          .soft(baseline.inside, "terrain hides content above the site")
          .toEqual(green);
        expect.soft(baseline.outside).toEqual(green);
        if (projectedFootprint === "mesh")
          expect.soft(coverage.inside).toEqual([255, 0, 0]);
        else expectRed(coverage.inside);
        expect
          .soft(coverage.outside, "terrain beyond the footprint")
          .toEqual(green);
        expect
          .soft(grazing.inside, "raised terrain ridge with coverage off")
          .toEqual(green);
        expect
          .soft(protectedRidge.inside, "raised terrain ridge with coverage on")
          .toEqual(green);
        expect.soft(restored.inside).toEqual(green);
        expect.soft(restored.outside).toEqual(green);
        if (wheel && zoomResult) {
          expectRed(wheel.inside);
          expect
            .soft(zoomResult.height, "eye above the 3-sigma splat extent")
            .toBeGreaterThan(4.6);
          expect
            .soft(zoomResult.height, "eye below hidden terrain")
            .toBeLessThan(4.99);
          expect
            .soft(zoomResult.hit?.[2], "wheel center still picks the splats")
            .toBeCloseTo(4, 1);
        }
      }
      if (getTextureLimits) {
        await tab.getByRole("button", { name: "Project", exact: true }).click();
        await tab
          .locator('body:is([data-texture-budget="painted"],[data-error])')
          .waitFor({ state: "attached" });
        expect(await tab.locator("body").getAttribute("data-error")).toBeNull();
        const encodedImage = await tab.locator("canvas").screenshot();
        const measurements = [
          { x: 22, y: 45, rgb: [236, 54, 66], name: "projector 1" },
          { x: 50, y: 45, rgb: [242, 190, 41], name: "projector 2" },
          { x: 78, y: 45, rgb: [58, 139, 232], name: "projector 3" },
          { x: 106, y: 45, rgb: [177, 60, 200], name: "projector 4" },
          { x: 64, y: 96, rgb: [255, 0, 0], name: "terrain replacement" },
          { x: 100, y: 105, rgb: [32, 220, 96], name: "uncovered raster" },
        ];
        for (const { x, y, rgb, name: fieldName } of measurements) {
          const pixel = await sharp(encodedImage)
            .extract({ left: x, top: y, width: 1, height: 1 })
            .removeAlpha()
            .raw()
            .toBuffer();
          expect.soft([...pixel], fieldName).toEqual(rgb);
        }
        const constraints = await getTextureLimits();
        expect(constraints).toBeDefined();
        if (sample === "textureBudget16") {
          expect(constraints?.device).toBe(16);
          expect
            .soft(
              await tab.locator('[data-role="texture-notice"]').textContent(),
            )
            .toMatch(/raster pages.*12.*11/i);
        } else if (constraints && constraints.adapter > 16) {
          expect(constraints.requested).toBeGreaterThanOrEqual(
            Math.min(21, constraints.adapter),
          );
          expect(constraints.device).toBeGreaterThanOrEqual(
            constraints.requested,
          );
        }
      }
      if (coverageOpacity) {
        const paintSpec = async (button: string, stage: string) => {
          await tab.getByRole("button", { name: button, exact: true }).click();
          await tab
            .locator(`body:is([data-coverage-opacity="${stage}"],[data-error])`)
            .waitFor({ state: "attached" });
          expect(
            await tab.locator("body").getAttribute("data-error"),
          ).toBeNull();
          const png = await tab.locator("canvas").screenshot();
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
        const [plain, coverage, faded, opaqueAgain, disposed] = [
          await paintSpec("Project", "plain"),
          await paintSpec("Update", "covered"),
          await paintSpec("Half opacity", "half"),
          await paintSpec("Full opacity", "opaque-again"),
          await paintSpec("Release", "released"),
        ];
        const green = [32, 220, 96];
        const red = [255, 0, 0];
        expect(plain[0]).toEqual(green);
        expect(plain[1]).toEqual(red);
        expect(plain[2]![0]).toBeGreaterThan(80);
        expect(plain[2]![1]).toBeGreaterThan(80);

        expect
          .soft(coverage[0], "opaque replacement below terrain")
          .toEqual(red);
        expect.soft(coverage[1]).toEqual(red);
        expect
          .soft(coverage[2], "authored BLEND over terrain")
          .toEqual(plain[2]);

        expect
          .soft(faded[0], "restored terrain over lower mesh")
          .toEqual(green);
        expect
          .soft(faded[1], "member opacity blends over terrain")
          .toEqual(plain[2]);
        expect.soft(opaqueAgain).toEqual([red, red, plain[2]]);
        expect.soft(disposed).toEqual([green, green, green]);
      }
      if (sample === "projection") {
        for (const [itemIndex, fieldName, expectedValue] of [
          [1, "Project", [239, 47, 50]],
          [2, "Update", [13, 77, 229]],
          [3, "Release", [32, 220, 96]],
        ] as const) {
          await tab
            .getByRole("button", { name: fieldName, exact: true })
            .click();
          await tab
            .locator("body[data-projection='" + itemIndex + "']")
            .waitFor({ state: "attached" });
          const bitmap = await tab.locator("canvas").screenshot();
          const midpoint = await sharp(bitmap)
            .extract({ left: 63, top: 63, width: 1, height: 1 })
            .removeAlpha()
            .raw()
            .toBuffer();
          expect([...midpoint]).toEqual(expectedValue);
        }
      }
      if (projectedFrames) {
        await tab.getByRole("button", { name: "Project", exact: true }).click();
        await tab
          .locator("body[data-projection='1']")
          .waitFor({ state: "attached" });
        const firstItem = (await projectedFrames.read()).at(-1)?.pixels[0];
        expect(firstItem).toEqual([239, 47, 50]);

        await tab.getByRole("button", { name: "Update", exact: true }).click();
        await tab
          .locator("body[data-projection='2']")
          .waitFor({ state: "attached" });
        const updated = (await projectedFrames.read()).at(-1)?.pixels[0];
        const cause = await tab.getByRole("alert").textContent();
        if (sample === "closedProjectionFrame") {
          expect(updated).toEqual([13, 77, 229]);
          expect(cause).toBe("");
        } else {
          expect
            .soft(updated, "the last valid drape remains visible")
            .toEqual(firstItem);
          expect
            .soft(cause?.trim(), "the invalid source is reported")
            .toBeTruthy();
        }
      }
      if (sample === "recoverElevation" || sample === "partialElevation") {
        await tab
          .locator("body[data-recovered]")
          .waitFor({ state: "attached" });
        if (sample === "partialElevation")
          expect(
            Number(
              await tab.locator("body").getAttribute("data-sample-height"),
            ),
          ).toBeCloseTo(150);
        return;
      }
      if (region) {
        await tab.getByRole("button", { name: "Look west" }).click();
        await tab
          .locator("body[data-west='true']")
          .waitFor({ state: "attached" });
        expect(outOfBounds).toEqual([]);
      }
      await tab.getByRole("button", { name: "Hide imagery" }).click();
      await attributions.waitFor({ state: "hidden" });
    } finally {
      await tab.close();
    }
  },
);

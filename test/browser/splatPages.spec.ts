import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

import {
  browserFor,
  closeBrowsers,
  collectPageFailures,
} from "./browserSession";
import { startStaticServer } from "./server";
import { gaussianGlb } from "../fixtures/gaussianGlb";

it("keeps visible splats through page growth, removal and device recreation", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "splat-pages-"));
  try {
    await build({
      configFile: false,
      base: "./",
      logLevel: "silent",
      build: {
        outDir: directory,
        lib: {
          entry: {
            fixture: resolve("test/browser/splatPagesPage.ts"),
            members: resolve("test/browser/splatMembersPage.ts"),
          },
          fileName: (_format, entry) => entry + ".js",
          formats: ["es"],
        },
      },
    });
    await writeFile(
      resolve(directory, "index.html"),
      `<!doctype html>
<link rel="icon" href="data:,">
<style>body{margin:0} #view{width:128px;height:128px}</style>
<div id="view"></div><output role="status"></output>
<button>Show both</button><button>Remove left</button><button>Recreate device</button><button>Orbit probe</button>
<script type="module" src="fixture.js"></script>`,
    );
    await writeFile(
      resolve(directory, "members.html"),
      '<!doctype html><style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div><output></output><script type="module" src="members.js"></script>',
    );
    const server = await startStaticServer({
      "/fixture": directory,
      "/decoder": resolve("dist"),
    });
    try {
      const browser = await browserFor(
        process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
          ? "headless-gpu"
          : "software",
      );
      const page = await browser.newPage({
        viewport: { width: 128, height: 240 },
      });
      const failures = collectPageFailures(page);
      try {
        await page.goto(server.origin + "/fixture/index.html");
        const output = page.locator("output");
        const expectColors = async (expected: readonly number[]) => {
          try {
            await page.waitForFunction((wanted) => {
              const value = document.querySelector("output")?.textContent;
              const pixels = value?.split(/[,/]/).map(Number) ?? [];
              return (
                pixels.length === wanted.length &&
                pixels.every((value, i) => Math.abs(value - wanted[i]!) <= 2)
              );
            }, expected);
          } catch (cause) {
            throw new Error(
              "Pixel output: " +
                (await output.textContent()) +
                "\n" +
                failures.join("\n"),
              { cause },
            );
          }
        };
        await expectColors([210, 30, 20, 16, 20, 28]);
        await page.getByRole("button", { name: "Show both" }).click();
        await expectColors([210, 30, 20, 20, 205, 40]);
        await page.getByRole("button", { name: "Remove left" }).click();
        await expectColors([16, 20, 28, 20, 205, 40]);
        await page.getByRole("button", { name: "Recreate device" }).click();
        await expectColors([16, 20, 28, 20, 205, 40]);
        expect(failures).toEqual([]);
        await page.addInitScript(() => {
          const createBuffer = GPUDevice.prototype.createBuffer;
          GPUDevice.prototype.createBuffer = function (descriptor) {
            if (descriptor.label === "gaussianKeysA") {
              const { dataset } = document.body;
              dataset.sortAllocations = String(
                Number(dataset.sortAllocations ?? 0) + 1,
              );
            }
            return createBuffer.call(this, descriptor);
          };
        });
        await page.goto(server.origin + "/fixture/index.html?sort=scratch");
        await output
          .filter({ hasText: /^\d+,\d+,\d+ \/ \d+,\d+,\d+$/ })
          .waitFor();
        const [childFrame, parentFrame] = (await output.textContent())!
          .split(" / ")
          .map((sample) => sample.split(",").map(Number));
        expect(childFrame![1]).toBeGreaterThan(200);
        expect(parentFrame![0]).toBeGreaterThan(200);
        expect(
          Number(
            await page.locator("body").getAttribute("data-sort-allocations"),
          ),
        ).toBe(2);

        const box = (x: number, width: number) => ({
          box: [x, 0, 0, width, 0, 0, 0, 0.3, 0, 0, 0, 0.3],
        });
        const tile = (uri: string, x: number) => ({
          content: { uri },
          boundingVolume: box(x, 0.3),
          geometricError: 0,
        });
        const glb = (
          x: readonly [number, number],
          color: readonly number[],
          directional = false,
        ) =>
          Buffer.from(
            gaussianGlb({
              degree: directional ? 1 : 0,
              mutate(_json, arrays) {
                arrays.get("POSITION")!.set([x[0], 0, 0, x[1], 0, 0, 0, 50, 0]);
                arrays.get("KHR_gaussian_splatting:SCALE")!.fill(0.24);
                arrays.get("KHR_gaussian_splatting:OPACITY")!.fill(1);
                const coefficients = color.map(
                  (channel) => (channel / 255 - 0.5) / 0.2820947917738781,
                );
                arrays
                  .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
                  .set([...coefficients, ...coefficients, ...coefficients]);
                if (directional) {
                  for (let coefficient = 0; coefficient < 3; coefficient += 1) {
                    arrays
                      .get(
                        "KHR_gaussian_splatting:SH_DEGREE_1_COEF_" +
                          coefficient,
                      )!
                      .set(
                        coefficient === 2
                          ? [0.6, 0, 0, 0.6, 0, 0, 0.6, 0, 0]
                          : new Float32Array(9),
                      );
                  }
                }
              },
            }),
          );
        await page.addInitScript(() => {
          const send = Worker.prototype.postMessage;
          Worker.prototype.postMessage = function (message: unknown, options?) {
            if (
              message &&
              typeof message === "object" &&
              "request" in message
            ) {
              const request = message.request;
              if (
                request &&
                typeof request === "object" &&
                "prepareTileset" in request &&
                "contentUrl" in request &&
                typeof request.contentUrl === "string" &&
                request.contentUrl.endsWith("/pyramid/tileset.json")
              )
                document.body.dataset.manifestWorker = "true";
            }
            return Reflect.apply(send, this, [message, options]);
          };
        });
        await page.route("**/pyramid/tileset.json", (route) =>
          route.fulfill({
            json: {
              asset: { version: "1.1" },
              geometricError: 16,
              root: {
                boundingVolume: box(0, 1),
                geometricError: 16,
                refine: "REPLACE",
                content: { uri: "root.glb" },
                children: [tile("left.glb", -0.75), tile("right.glb", 0.75)],
              },
            },
          }),
        );
        await page.route("**/pyramid/root.glb", (route) =>
          route.fulfill({ body: glb([-0.75, 0.75], [210, 30, 20]) }),
        );
        await page.route("**/pyramid/left.glb", (route) =>
          route.fulfill({ body: glb([-0.75, -0.75], [20, 40, 210], true) }),
        );
        let releaseRight!: () => void;
        const held = new Promise<void>((release) => {
          releaseRight = release;
        });
        await page.route("**/pyramid/right.glb", async (route) => {
          await held;
          await route.fulfill({ body: glb([0.75, 0.75], [20, 205, 40]) });
        });
        try {
          await Promise.all([
            page.waitForResponse("**/pyramid/left.glb"),
            page.goto(
              server.origin +
                "/fixture/index.html?tileset=" +
                encodeURIComponent("/pyramid/tileset.json"),
            ),
          ]);
          await expectColors([210, 30, 20, 210, 30, 20]);
          expect(
            await page.locator("body").getAttribute("data-manifest-worker"),
          ).toBe("true");
          releaseRight();
          await page.waitForFunction(() => {
            const v = document
              .querySelector("output")
              ?.textContent?.split(/[,/]/)
              .map(Number);
            return v?.length === 6 && v[2]! > 170 && v[4]! > 160 && v[0]! > 30;
          });
          const before = Number((await output.textContent())!.split(",")[0]);
          await page.getByRole("button", { name: "Orbit probe" }).click();
          await page.waitForFunction((previous) => {
            const v = document
              .querySelector("output")
              ?.textContent?.split(/[,/]/)
              .map(Number);
            return (
              v?.length === 6 &&
              v[2]! > 170 &&
              v[4]! > 160 &&
              v[0]! < previous - 12
            );
          }, before);
          expect(failures).toEqual([]);
        } finally {
          releaseRight();
        }

        const readOverlap = async (sort: string) => {
          await page.goto(server.origin + "/fixture/index.html?sort=" + sort);
          const painted = output.filter({ hasText: /^\d+,\d+,\d+$/ });
          await painted.waitFor();
          return (await painted.textContent())!.split(",").map(Number);
        };
        const exact = await readOverlap("exact");
        expect(exact[0]!).toBeGreaterThan(exact[2]!);
        expect(await readOverlap("exact-reversed")).toEqual(exact);
        expect(await readOverlap("compact")).toEqual(exact);
        expect(await readOverlap("compact-reversed")).toEqual(exact);

        await page.goto(server.origin + "/fixture/index.html?sort=fade");
        const transition = output.filter({
          hasText: /^\d+,\d+,\d+ \/ \d+,\d+,\d+ \/ \d+,\d+,\d+$/,
        });
        await transition.waitFor();
        const [beforeFade, midpoint, afterFade] =
          (await transition.textContent())!
            .split(" / ")
            .map((sample) => sample.split(",").map(Number));
        expect(beforeFade![0]!).toBeGreaterThan(180);
        expect(afterFade![1]!).toBeGreaterThan(180);
        expect(midpoint![0]!).toBeGreaterThan(afterFade![0]! + 25);
        expect(midpoint![1]!).toBeGreaterThan(beforeFade![1]! + 25);

        const interrupted = await readOverlap("interrupt");
        expect(interrupted[0]!).toBeLessThan(25);
        expect(interrupted[1]!).toBeGreaterThan(20);
        expect(interrupted[2]!).toBeGreaterThan(30);

        const overlap = (a: boolean) =>
          Buffer.from(
            gaussianGlb({
              mutate(_json, arrays) {
                const colors = a
                  ? [255, 0, 0, 0, 0, 255]
                  : [0, 255, 0, 0, 255, 0];
                arrays
                  .get("POSITION")!
                  .set(
                    a
                      ? [0, 0, 0, 0, -2, 0, 0.9, 0, 0]
                      : [0, -1, 0, 50, 0, 0, 60, 0, 0],
                  );
                arrays.get("KHR_gaussian_splatting:SCALE")!.fill(0.12);
                arrays
                  .get("KHR_gaussian_splatting:OPACITY")!
                  .set([0.55, 0.55, 0.0038]);
                arrays
                  .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
                  .set(
                    [...colors, 255, 255, 255].map(
                      (value) => (value / 255 - 0.5) / 0.2820947917738781,
                    ),
                  );
              },
            }),
          );
        const a = overlap(true);
        const b = overlap(false);
        await page.route(/\/overlap\/[ab]\/tileset\.json$/, (route) =>
          route.fulfill({
            json: {
              asset: { version: "1.1" },
              geometricError: 0,
              root: {
                boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 3] },
                geometricError: 0,
                refine: "REPLACE",
                content: { uri: "points.glb" },
              },
            },
          }),
        );
        await page.route(/\/overlap\/[ab]\/points\.glb$/, (route) =>
          route.fulfill({
            body: route.request().url().includes("/overlap/a/") ? a : b,
          }),
        );
        const membersPixel = async (
          quality: "exact" | 16 | 24 | undefined,
          reversed: boolean,
        ) => {
          await page.route(
            "**/fixture/members.html*",
            async (route) => {
              const reply = await route.fetch();
              const html = await reply.text();
              await route.fulfill({
                response: reply,
                body: html.replace(
                  '<script type="module"',
                  "<script>window.quality=" +
                    JSON.stringify(quality) +
                    ';</script><script type="module"',
                ),
              });
            },
            { times: 1 },
          );
          await page.goto(
            server.origin +
              "/fixture/members.html" +
              (reversed ? "?reverse" : ""),
          );
          const rendered = page.locator('output[data-ready="true"]');
          await rendered.waitFor();
          return JSON.parse((await rendered.textContent())!) as {
            center: number[];
            faint: number[];
          };
        };
        const exactMembers = await membersPixel("exact", false);
        expect(exactMembers.center[0]!).toBeGreaterThan(
          exactMembers.center[1]!,
        );
        expect(exactMembers.center[1]!).toBeGreaterThan(
          exactMembers.center[2]!,
        );
        expect(exactMembers.faint[0]!).toBeGreaterThan(0);
        expect(await membersPixel("exact", true)).toEqual(exactMembers);
        for (const quality of [undefined, 16, 24] as const) {
          for (const reversed of [false, true]) {
            expect(await membersPixel(quality, reversed)).toEqual({
              center: exactMembers.center,
              faint: [0, 0, 0],
            });
          }
        }
      } finally {
        await page.close();
      }
    } finally {
      await closeBrowsers();
      await server.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

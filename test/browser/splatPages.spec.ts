import { resolve } from "node:path";
import { expect, it } from "vitest";

import { collectPageFailures } from "./browserSession";
import { openFixturePage } from "./fixturePage";
import { gaussianGlb } from "../fixtures/gaussianGlb";

it("keeps visible splats through page growth, removal and device recreation", async () => {
  const sampleData = await openFixturePage({
    name: "splat-pages",
    entry: {
      fixture: "test/browser/splatPagesPage.ts",
      members: "test/browser/splatMembersPage.ts",
    },
    html: {
      "index.html": `<!doctype html>
<link rel="icon" href="data:,">
<style>body{margin:0} #view{width:128px;height:128px}</style>
<div id="view"></div><output role="status"></output>
<button>Show both</button><button>Remove left</button><button>Recreate device</button><button>Orbit probe</button>
<script type="module" src="fixture.js"></script>`,
      "members.html":
        '<!doctype html><style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div><output></output><script type="module" src="members.js"></script>',
    },
    mounts: { "/decoder": resolve("dist") },
  });
  try {
    const { browser: chromiumInstance, server: httpServer } = sampleData;
    const tab = await chromiumInstance.newPage({
      viewport: { width: 128, height: 240 },
    });
    const issues = collectPageFailures(tab);
    try {
      await tab.goto(httpServer.origin + "/fixture/index.html");
      const out = tab.locator("output");
      const expectColors = async (expectedValue: readonly number[]) => {
        try {
          await tab.waitForFunction((desired) => {
            const inputValue = document.querySelector("output")?.textContent;
            const pixelData = inputValue?.split(/[,/]/).map(Number) ?? [];
            return (
              pixelData.length === desired.length &&
              pixelData.every(
                (value, index) => Math.abs(value - desired[index]!) <= 2,
              )
            );
          }, expectedValue);
        } catch (cause) {
          throw new Error(
            "Sampled pixels: " +
              (await out.textContent()) +
              "\n" +
              issues.join("\n"),
            { cause },
          );
        }
      };
      await expectColors([210, 30, 20, 16, 20, 28]);
      await tab.getByRole("button", { name: "Show both" }).click();
      await expectColors([210, 30, 20, 20, 205, 40]);
      await tab.getByRole("button", { name: "Remove left" }).click();
      await expectColors([16, 20, 28, 20, 205, 40]);
      await tab.getByRole("button", { name: "Recreate device" }).click();
      await expectColors([16, 20, 28, 20, 205, 40]);
      expect(issues).toEqual([]);
      await tab.addInitScript(() => {
        const allocateBuffer = GPUDevice.prototype.createBuffer;
        GPUDevice.prototype.createBuffer = function (description) {
          if (description.label === "gaussianKeysA") {
            const { dataset: dataSet } = document.body;
            dataSet.sortAllocations = String(
              Number(dataSet.sortAllocations ?? 0) + 1,
            );
          }
          return allocateBuffer.call(this, description);
        };
      });
      await tab.goto(httpServer.origin + "/fixture/index.html?sort=scratch");
      await out.filter({ hasText: /^\d+,\d+,\d+ \/ \d+,\d+,\d+$/ }).waitFor();
      const [childFrame, parentFrame] = (await out.textContent())!
        .split(" / ")
        .map((sample) => sample.split(",").map(Number));
      expect(childFrame![1]).toBeGreaterThan(200);
      expect(parentFrame![0]).toBeGreaterThan(200);
      expect(
        Number(await tab.locator("body").getAttribute("data-sort-allocations")),
      ).toBe(2);

      const rect = (x: number, width: number) => ({
        box: [x, 0, 0, width, 0, 0, 0, 0.3, 0, 0, 0, 0.3],
      });
      const mapTile = (uri: string, tileX: number) => ({
        content: { uri },
        boundingVolume: rect(tileX, 0.3),
        geometricError: 0,
      });
      const modelBytes = (
        pixelX: readonly [number, number],
        shade: readonly number[],
        directional = false,
      ) =>
        Buffer.from(
          gaussianGlb({
            degree: directional ? 1 : 0,
            mutate(_json, components) {
              components
                .get("POSITION")!
                .set([pixelX[0], 0, 0, pixelX[1], 0, 0, 0, 50, 0]);
              components.get("KHR_gaussian_splatting:SCALE")!.fill(0.24);
              components.get("KHR_gaussian_splatting:OPACITY")!.fill(1);
              const coefficients = shade.map(
                (component) => (component / 255 - 0.5) / 0.2820947917738781,
              );
              components
                .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
                .set([...coefficients, ...coefficients, ...coefficients]);
              if (directional) {
                for (let coefficient = 0; coefficient < 3; coefficient += 1) {
                  components
                    .get(
                      "KHR_gaussian_splatting:SH_DEGREE_1_COEF_" + coefficient,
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
      await tab.addInitScript(() => {
        const sendMessage = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (detail: unknown, config?) {
          if (detail && typeof detail === "object" && "request" in detail) {
            const pendingRequest = detail.request;
            if (
              pendingRequest &&
              typeof pendingRequest === "object" &&
              "prepareTileset" in pendingRequest &&
              "contentUrl" in pendingRequest &&
              typeof pendingRequest.contentUrl === "string" &&
              pendingRequest.contentUrl.endsWith("/pyramid/tileset.json")
            )
              document.body.dataset.manifestWorker = "true";
          }
          return Reflect.apply(sendMessage, this, [detail, config]);
        };
      });
      await tab.route("**/pyramid/tileset.json", (intercept) =>
        intercept.fulfill({
          json: {
            asset: { version: "1.1" },
            geometricError: 16,
            root: {
              boundingVolume: rect(0, 1),
              geometricError: 16,
              refine: "REPLACE",
              content: { uri: "root.glb" },
              children: [
                mapTile("left.glb", -0.75),
                mapTile("right.glb", 0.75),
              ],
            },
          },
        }),
      );
      await tab.route("**/pyramid/root.glb", (intercept) =>
        intercept.fulfill({ body: modelBytes([-0.75, 0.75], [210, 30, 20]) }),
      );
      await tab.route("**/pyramid/left.glb", (intercept) =>
        intercept.fulfill({
          body: modelBytes([-0.75, -0.75], [20, 40, 210], true),
        }),
      );
      const { promise: held, resolve: releaseRight } =
        Promise.withResolvers<void>();
      await tab.route("**/pyramid/right.glb", async (intercept) => {
        await held;
        await intercept.fulfill({
          body: modelBytes([0.75, 0.75], [20, 205, 40]),
        });
      });
      try {
        await Promise.all([
          tab.waitForResponse("**/pyramid/left.glb"),
          tab.goto(
            httpServer.origin +
              "/fixture/index.html?tileset=" +
              encodeURIComponent("/pyramid/tileset.json"),
          ),
        ]);
        await expectColors([210, 30, 20, 210, 30, 20]);
        expect(
          await tab.locator("body").getAttribute("data-manifest-worker"),
        ).toBe("true");
        releaseRight();
        await tab.waitForFunction(() => {
          const v = document
            .querySelector("output")
            ?.textContent?.split(/[,/]/)
            .map(Number);
          return v?.length === 6 && v[2]! > 170 && v[4]! > 160 && v[0]! > 30;
        });
        const initial = Number((await out.textContent())!.split(",")[0]);
        await tab.getByRole("button", { name: "Orbit probe" }).click();
        await tab.waitForFunction((prior) => {
          const v = document
            .querySelector("output")
            ?.textContent?.split(/[,/]/)
            .map(Number);
          return (
            v?.length === 6 && v[2]! > 170 && v[4]! > 160 && v[0]! < prior - 12
          );
        }, initial);
        expect(issues).toEqual([]);
      } finally {
        releaseRight();
      }

      const sampleOverlap = async (sort: string) => {
        await tab.goto(httpServer.origin + "/fixture/index.html?sort=" + sort);
        const painted = out.filter({ hasText: /^\d+,\d+,\d+$/ });
        await painted.waitFor();
        return (await painted.textContent())!.split(",").map(Number);
      };
      const exact = await sampleOverlap("exact");
      expect(exact[0]!).toBeGreaterThan(exact[2]!);
      expect(await sampleOverlap("exact-reversed")).toEqual(exact);
      expect(await sampleOverlap("compact")).toEqual(exact);
      expect(await sampleOverlap("compact-reversed")).toEqual(exact);

      await tab.goto(httpServer.origin + "/fixture/index.html?sort=fade");
      const transition = out.filter({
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

      await tab.goto(httpServer.origin + "/fixture/index.html?sort=interrupt");
      await transition.waitFor();
      const [during, stableFrame, direct] = (await transition.textContent())!
        .split(" / ")
        .map((sample) => sample.split(",").map(Number));
      // Children fade over the parent.
      expect(during![0]!).toBeGreaterThan(10);
      expect(during![2]!).toBeGreaterThan(30);
      expect(stableFrame).toEqual(direct);

      await tab.goto(
        httpServer.origin + "/fixture/index.html?sort=compact-sibling",
      );
      const sibling = out.filter({ hasText: /^\d+,\d+,\d+ \/ \d+,\d+,\d+$/ });
      await sibling.waitFor();
      const [firstSibling, settledSibling] = (await sibling.textContent())!
        .split(" / ")
        .map((sample) => sample.split(",").map(Number));
      expect(settledSibling![2]!).toBeGreaterThan(180);
      expect(firstSibling).toEqual(settledSibling);

      await tab.goto(
        httpServer.origin + "/fixture/index.html?sort=compact-crossing",
      );
      await sibling.waitFor();
      const [leftView, rightView] = (await sibling.textContent())!
        .split(" / ")
        .map((sample) => sample.split(",").map(Number));
      expect(leftView![0]!).toBeGreaterThan(leftView![2]!);
      expect(rightView![2]!).toBeGreaterThan(rightView![0]!);

      await tab.goto(
        httpServer.origin + "/fixture/index.html?sort=compact-independent",
      );
      await sibling.waitFor();
      const [atDeadline, settled] = (await sibling.textContent())!.split(" / ");
      expect(atDeadline).toBe(settled);

      const overlap = (first: boolean) =>
        Buffer.from(
          gaussianGlb({
            mutate(_json, components) {
              const palette = first
                ? [255, 0, 0, 0, 0, 255]
                : [0, 255, 0, 0, 255, 0];
              components
                .get("POSITION")!
                .set(
                  first
                    ? [0, 0, 0, 0, -2, 0, 0.9, 0, 0]
                    : [0, -1, 0, 50, 0, 0, 60, 0, 0],
                );
              components.get("KHR_gaussian_splatting:SCALE")!.fill(0.12);
              components
                .get("KHR_gaussian_splatting:OPACITY")!
                .set([0.55, 0.55, 7 / 255]);
              components
                .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
                .set(
                  [...palette, 255, 255, 255].map(
                    (inputValue) =>
                      (inputValue / 255 - 0.5) / 0.2820947917738781,
                  ),
                );
            },
          }),
        );
      const first = overlap(true);
      const second = overlap(false);
      await tab.route(/\/overlap\/[ab]\/tileset\.json$/, (intercept) =>
        intercept.fulfill({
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
      await tab.route(/\/overlap\/[ab]\/points\.glb$/, (intercept) =>
        intercept.fulfill({
          body: intercept.request().url().includes("/overlap/a/")
            ? first
            : second,
        }),
      );
      const readMemberPixel = async (
        quality:
          | { keyBits: "exact" | 16 | 24; alphaCutoff?: number }
          | undefined,
        reversed: boolean,
      ) => {
        await tab.route(
          "**/fixture/members.html*",
          async (intercept) => {
            const reply = await intercept.fetch();
            const markup = await reply.text();
            await intercept.fulfill({
              response: reply,
              body: markup.replace(
                '<script type="module"',
                "<script>window.quality=" +
                  JSON.stringify(quality) +
                  ';</script><script type="module"',
              ),
            });
          },
          { times: 1 },
        );
        await tab.goto(
          httpServer.origin +
            "/fixture/members.html" +
            (reversed ? "?reverse" : ""),
        );
        const rendered = tab.locator('output[data-ready="true"]');
        await rendered.waitFor();
        return JSON.parse((await rendered.textContent())!) as {
          center: number[];
          faint: number[];
        };
      };
      const expectedMembers = await readMemberPixel(
        { keyBits: "exact" },
        false,
      );
      expect(expectedMembers.center[0]!).toBeGreaterThan(
        expectedMembers.center[1]!,
      );
      expect(expectedMembers.center[1]!).toBeGreaterThan(
        expectedMembers.center[2]!,
      );
      expect(expectedMembers.faint[0]!).toBeGreaterThan(0);
      expect(
        await readMemberPixel({ keyBits: 16, alphaCutoff: 8 / 255 }, false),
      ).toEqual({
        center: expectedMembers.center,
        faint: [0, 0, 0],
      });
      expect(await readMemberPixel({ keyBits: "exact" }, true)).toEqual(
        expectedMembers,
      );
      for (const quality of [
        undefined,
        { keyBits: 16 },
        { keyBits: 24 },
      ] as const) {
        for (const reversed of [false, true]) {
          expect(await readMemberPixel(quality, reversed)).toEqual(
            expectedMembers,
          );
        }
      }
    } finally {
      await tab.close();
    }
  } finally {
    await sampleData.close();
  }
});

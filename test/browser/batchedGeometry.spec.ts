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

it("shares the point budget and preserves opaque mesh coverage through a complementary fade", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "batched-geometry-"));
  try {
    await build({
      configFile: false,
      base: "./",
      logLevel: "silent",
      build: {
        outDir: directory,
        lib: {
          entry: resolve("test/browser/batchedGeometryPage.ts"),
          fileName: "fixture",
          formats: ["es"],
        },
      },
    });
    await writeFile(
      resolve(directory, "index.html"),
      "<!doctype html><link rel=icon href=data:,><style>body{margin:0}#view{width:128px;height:128px}</style><div id=view></div><output></output><button>Show both point clouds</button><script type=module src=fixture.js></script>",
    );
    const server = await startStaticServer({ "/fixture": directory });
    try {
      const browser = await browserFor(
        process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
          ? "headless-gpu"
          : "software",
      );
      const page = await browser.newPage({
        viewport: { width: 128, height: 200 },
      });
      const failures = collectPageFailures(page);
      try {
        const expectOutput = async (value: string) => {
          try {
            await page.locator("output").filter({ hasText: value }).waitFor();
          } catch (cause) {
            throw new Error(
              "Frame output: " +
                (await page.locator("output").textContent()) +
                "\n" +
                failures.join("\n"),
              { cause },
            );
          }
        };
        await page.goto(server.origin + "/fixture/index.html?points");
        await expectOutput("red / background");
        await page
          .getByRole("button", { name: "Show both point clouds" })
          .click();
        await expectOutput("red / green");
        await page.goto(server.origin + "/fixture/index.html?mesh");
        await expectOutput("red and green, complete coverage");
        expect(failures).toEqual([]);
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

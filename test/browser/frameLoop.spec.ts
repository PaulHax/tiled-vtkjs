import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import sharp from "sharp";
import { build } from "vite";
import { expect, it } from "vitest";
import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer } from "./server";

it("draws across held completions, caps queued frames and resumes", async () => {
  const folder = await mkdtemp(resolve(tmpdir(), "frame-loop-browser-"));
  const mode =
    process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
      ? "headless-gpu"
      : "software";
  try {
    await build({
      build: {
        lib: {
          entry: resolve("test/browser/frameLoopPage.ts"),
          fileName: "frameLoopPage",
          formats: ["es"],
        },
        outDir: folder,
      },
      configFile: false,
      logLevel: "silent",
    });
    await writeFile(
      resolve(folder, "index.html"),
      '<!doctype html><style>#view{width:96px;height:64px}</style><div id="view"></div><output id="status"></output><button id="release" disabled>Release GPU completion</button><script type="module" src="/frameLoopPage.js"></script>',
    );
    const server = await startStaticServer({ "/": folder });
    try {
      const browser = await browserFor(mode);
      const page = await browser.newPage();
      await page.goto(server.origin);
      await page
        .getByText("3 draws in 5 ticks with GPU completion held")
        .waitFor();
      const png = await page.locator("canvas").screenshot();
      const pixel = await sharp(png)
        .extract({ left: 12, top: 12, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      expect(pixel[0]).toBeGreaterThan(150);
      expect(pixel[1]).toBeLessThan(100);
      await page
        .getByRole("button", { name: "Release GPU completion" })
        .click();
      await page.getByText("4 draws after GPU completion").waitFor();
    } finally {
      await closeBrowsers();
      await server.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

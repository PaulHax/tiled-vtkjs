import { expect, it } from "vitest";
import {
  EXAMPLE_DIST,
  FIXTURES,
  browserFor,
  closeBrowsers,
  collectPageFailures,
} from "./browserSession";
import { startStaticServer } from "./server";

it("opens real COPC in both point examples and applies the instrumented scene controls", async () => {
  const server = await startStaticServer({
    "/fixtures": FIXTURES,
    "/": EXAMPLE_DIST,
  });
  try {
    const browser = await browserFor(
      process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
        ? "headless-gpu"
        : "software",
    );
    const page = await browser.newPage({
      viewport: { width: 900, height: 650 },
    });
    const failures = collectPageFailures(page);
    try {
      const cloud = encodeURIComponent(
        server.origin + "/fixtures/multipage.copc.laz",
      );
      await page.goto(server.origin + "/simple/index.html?cloud=" + cloud);
      await page
        .locator("#status")
        .filter({ hasText: /[1-9][\d,]* points/ })
        .waitFor();
      await page.goto(
        server.origin + "/instrumented/index.html?cloud=" + cloud,
      );
      await page
        .locator("#message")
        .filter({ hasText: "Point cloud ready" })
        .waitFor();
      await page
        .getByLabel("Point size", { exact: true })
        .selectOption("fixed");
      expect(await page.locator("#point-size-value").textContent()).toBe(
        "2.00 px",
      );
      await page.getByRole("button", { name: "Start", exact: true }).click();
      await page
        .locator("#telemetry-status")
        .filter({ hasText: /Recording.*[1-9]\d* frames/ })
        .waitFor();
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      expect(
        await page.getByRole("button", { name: "Download" }).isEnabled(),
      ).toBe(true);
      expect(failures).toEqual([]);
    } finally {
      await page.close();
    }
  } finally {
    await closeBrowsers();
    await server.close();
  }
});

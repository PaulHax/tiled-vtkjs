import sharp from "sharp";
import { expect, it } from "vitest";
import { openFixturePage } from "./fixturePage";

it("draws across held completions, caps queued frames and resumes", async () => {
  const sample = await openFixturePage({
    name: "frame-loop-browser",
    entry: "test/browser/frameLoopPage.ts",
    html: {
      "index.html":
        '<!doctype html><style>#view{width:96px;height:64px}</style><div id="view"></div><output id="status"></output><button id="release" disabled>Release GPU completion</button><script type="module" src="/fixture.js"></script>',
    },
    at: "/",
  });
  try {
    const { browser: chromiumInstance, server: httpServer } = sample;
    const tab = await chromiumInstance.newPage();
    await tab.goto(httpServer.origin);
    await tab
      .getByText("3 draws in 5 ticks with GPU completion held")
      .waitFor();
    const encodedImage = await tab.locator("canvas").screenshot();
    const pixel = await sharp(encodedImage)
      .extract({ left: 12, top: 12, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
    expect(pixel[0]).toBeGreaterThan(150);
    expect(pixel[1]).toBeLessThan(100);
    await tab.getByRole("button", { name: "Release GPU completion" }).click();
    await tab.getByText("4 draws after GPU completion").waitFor();
  } finally {
    await sample.close();
  }
});

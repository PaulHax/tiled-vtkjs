import { expect, it } from "vitest";
import { openFixturePage } from "./fixturePage";

it("preserves the color of a translucent mesh in ImageData", async () => {
  const fixture = await openFixturePage({
    name: "color-readback",
    entry: "test/browser/colorReadbackPage.ts",
    html: {
      "index.html": `<!doctype html><style>main{width:64px;height:64px}</style>
<main></main><output></output><script type="module" src="fixture.js"></script>`,
    },
  });
  try {
    const page = await fixture.browser.newPage();
    await page.goto(fixture.url("index.html"));
    const output = page.locator("output");
    await output.waitFor();
    const { corner, center } = JSON.parse(await output.innerText());
    expect(corner).toEqual([0, 0, 0, 0]);
    for (const [channel, expected] of [255, 128, 64, 128].entries())
      expect(Math.abs(center[channel] - expected)).toBeLessThanOrEqual(1);
  } finally {
    await fixture.close();
  }
});

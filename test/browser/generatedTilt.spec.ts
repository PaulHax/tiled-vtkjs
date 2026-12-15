import { afterAll, beforeAll, expect, it } from "vitest";

import {
  canvasFixture,
  openFixturePage,
  type FixturePage,
} from "./fixturePage";

const viewportWidth = 320;
const viewportHeight = 240;

let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "generated-tilt",
    entry: "test/browser/generatedTiltPage.ts",
    html: {
      "index.html": canvasFixture(viewportWidth, viewportHeight),
    },
    at: "/",
  });
}, 180_000);

afterAll(() => servedPage?.close());

const scan = async (pitches: readonly number[]) => {
  const tab = await servedPage!.browser.newPage({
    viewport: { width: viewportWidth, height: viewportHeight },
    deviceScaleFactor: 1,
  });
  try {
    await tab.goto(servedPage!.url(`index.html?pitches=${pitches.join(",")}`));
    const responseBody = tab.locator("body");
    await tab
      .locator("body:is([data-result],[data-error])")
      .waitFor({ state: "attached" });
    expect(await responseBody.getAttribute("data-error")).toBeNull();
    return JSON.parse((await responseBody.getAttribute("data-result"))!) as {
      steps: string[][];
      pictures: string[];
    };
  } finally {
    await tab.close();
  }
};

it("uses cached tiles when tilting back", async () => {
  // Tilt from nadir to 60 degrees and back in two-degree increments.
  const output = Array.from({ length: 31 }, (_, index) => 2 * index);
  const back = output.slice(0, -1).reverse();
  const { steps: stepCount, pictures: frames } = await scan([
    ...output,
    ...back,
  ]);
  const painted = new Set(stepCount.slice(0, output.length).flat());
  expect(painted.size).toBeGreaterThan(0);

  const lowBack = stepCount
    .slice(output.length)
    .filter((_, index) => back[index]! <= 30);
  expect(lowBack.flat().filter((paintSpec) => !painted.has(paintSpec))).toEqual(
    [],
  );

  expect(
    Buffer.from(frames[1]!, "base64").equals(Buffer.from(frames[0]!, "base64")),
  ).toBe(true);
});

import { expect, it } from "vitest";
import { collectPageFailures } from "./browserSession";
import { openFixturePage } from "./fixturePage";

it("shares the point budget and preserves opaque mesh coverage through a complementary fade", async () => {
  const sample = await openFixturePage({
    name: "batched-geometry",
    entry: "test/browser/batchedGeometryPage.ts",
    html: {
      "index.html":
        "<!doctype html><link rel=icon href=data:,><style>body{margin:0}#view{width:128px;height:128px}</style><div id=view></div><output></output><button>Show both point clouds</button><script type=module src=fixture.js></script>",
    },
  });
  try {
    const { browser: chromiumInstance, server: httpServer } = sample;
    const tab = await chromiumInstance.newPage({
      viewport: { width: 128, height: 200 },
    });
    const issues = collectPageFailures(tab);
    try {
      const waitForOutput = async (value: string) => {
        try {
          await tab.locator("output").filter({ hasText: value }).waitFor();
        } catch (cause) {
          throw new Error(
            "Rendered frames: " +
              (await tab.locator("output").textContent()) +
              "\n" +
              issues.join("\n"),
            { cause },
          );
        }
      };
      await tab.goto(httpServer.origin + "/fixture/index.html?points");
      await waitForOutput("red / background");
      await tab.getByRole("button", { name: "Show both point clouds" }).click();
      await waitForOutput("red / green");
      await tab.goto(httpServer.origin + "/fixture/index.html?mesh");
      await waitForOutput("red and green, complete coverage");
      expect(issues).toEqual([]);
    } finally {
      await tab.close();
    }
  } finally {
    await sample.close();
  }
});

import { resolve } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openFixturePage, type FixturePage } from "./fixturePage";
import type { StaticServer } from "./server";

let server: StaticServer;
let chromiumInstance: Browser;
let servedPage: FixturePage | undefined;

beforeAll(async () => {
  servedPage = await openFixturePage({
    name: "decode-grace",
    entry: "test/browser/tilesetDecodeGracePage.ts",
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}#view{width:96px;height:96px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
    },
    mounts: { "/dist": resolve("dist") },
  });
  ({ browser: chromiumInstance, server } = servedPage);
});

afterAll(() => servedPage?.close());

const observe = async (slabs = false) => {
  const page = await chromiumInstance.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const url = new URL("/fixture/index.html", server.origin);
    if (slabs) url.searchParams.set("slabs", "");
    await page.goto(url.href);
    const output = page.locator("output[data-ready=true]");
    await output.waitFor({ state: "attached" }).catch(async (cause) => {
      const phase = await page.locator("output").getAttribute("data-phase");
      throw new Error(
        "Decode fixture phase " + phase + ". " + errors.join("\n"),
        { cause },
      );
    });
    return JSON.parse((await output.textContent())!);
  } finally {
    await page.close();
  }
};

it("renders a returning tile from the response delivered while its decoder was busy", async () => {
  expect(await observe()).toEqual({ deliveries: 1, visible: true });
});

it("returns unused mesh backing slabs after tile eviction while the scene stays mounted", async () => {
  const { before, evicted, released } = await observe(true);
  expect(before.visible).toBe(true);
  expect(before.managed).toBeGreaterThan(0);
  expect(before.slabs).toBeGreaterThan(before.managed);
  expect(evicted).toEqual({ visible: false, managed: 0, slabs: 0 });
  expect(released).toBe(0);
});

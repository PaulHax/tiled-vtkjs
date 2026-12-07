import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";

let directory: string;
let server: StaticServer;

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), "selection-order-"));
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      lib: {
        entry: resolve("test/browser/selectionOrderPage.mjs"),
        fileName: "fixture",
        formats: ["es"],
      },
    },
  });
  await writeFile(
    resolve(directory, "index.html"),
    '<!doctype html><style>body{margin:0}#view{width:96px;height:96px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
  );
  server = await startStaticServer({
    "/fixture": directory,
    "/dist": resolve("dist"),
  });
});

afterAll(async () => {
  await closeBrowsers();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const requestsFor = async (mode: "sibling" | "first") => {
  const browser = await browserFor(
    process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
      ? "headless-gpu"
      : "software",
  );
  const page = await browser.newPage();
  try {
    const url = new URL("/fixture/index.html", server.origin);
    url.searchParams.set("test", mode);
    await page.goto(url.href);
    const output = page.locator("output[data-ready=true]");
    await output.waitFor({ state: "attached" });
    const result = JSON.parse((await output.textContent())!);
    expect(result.failures).toEqual([]);
    return result.requests;
  } finally {
    await page.close();
  }
};

it("requests the offscreen replacement sibling before deeper visible detail", async () => {
  const requests = await requestsFor("sibling");
  expect(requests).toEqual(["sibling.gltf", "detail.gltf"]);
});

it("requests only the coarse terrain cut on the first frame under a one-patch limit", async () => {
  expect(await requestsFor("first")).toEqual(["0/0/0"]);
});

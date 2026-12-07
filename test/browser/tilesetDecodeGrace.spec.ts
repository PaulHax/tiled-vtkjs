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
  directory = await mkdtemp(resolve(tmpdir(), "decode-grace-"));
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      lib: {
        entry: resolve("test/browser/tilesetDecodeGracePage.mjs"),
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

const observe = async (slabs = false) => {
  const browser = await browserFor(
    process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1"
      ? "headless-gpu"
      : "software",
  );
  const page = await browser.newPage();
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

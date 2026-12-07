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

const observe = async (
  mode:
    | "sibling"
    | "first"
    | "implicit"
    | "gaussian"
    | "memory"
    | "replacement",
) => {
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
    await output.waitFor({ state: "attached" }).catch(async (cause) => {
      const fixture = await page
        .locator("output")
        .evaluate((element) => ({ ...element.dataset }));
      throw new Error(JSON.stringify(fixture), { cause });
    });
    return JSON.parse((await output.textContent())!);
  } finally {
    await page.close();
  }
};

it("requests the offscreen replacement sibling before deeper visible detail", async () => {
  const { requests, failures } = await observe("sibling");
  expect(failures).toEqual([]);
  expect(requests).toEqual(["sibling.gltf", "detail.gltf"]);
});

it("requests only the coarse terrain cut on the first frame under a one-patch limit", async () => {
  const { requests, failures } = await observe("first");
  expect(failures).toEqual([]);
  expect(requests).toEqual(["0/0/0"]);
});

it("renders the healthy implicit branch after the adjacent subtree fails", async () => {
  const result = await observe("implicit");
  expect(result).toMatchObject({
    drawn: ["root/0/0/0/1"],
    errors: [expect.stringMatching(/subtree.*404/i)],
  });
});

it("delivers implicit subtree parsing to the decoder worker", async () => {
  const { workerRequests } = await observe("implicit");
  expect(workerRequests).toEqual(["0/0/0.subtree", "4/1/0.subtree"]);
});

it("reports physical Gaussian page saturation and retains the painted member", async () => {
  const { before, saturated, errors, drawn } = await observe("gaussian");
  expect(before[0]).toBeGreaterThan(120);
  expect(before[1]).toBeLessThan(30);
  expect(saturated).toEqual(before);
  expect(drawn).toBe(0);
  expect(errors.join("\n")).toMatch(
    /splat page capacity 1 cannot hold 2 pages/i,
  );
});

it("reports visible cache overshoot and the charges for both drawn members", async () => {
  const result = await observe("memory");
  expect(result).toMatchObject({ before: 0, limit: 1 });
  expect(result.after).toBe(result.total - result.limit);
  expect(result.after).toBeGreaterThan(0);
  expect(result.members).toEqual({
    east: expect.any(Number),
    west: expect.any(Number),
  });
  expect(result.members.east).toBeGreaterThan(0);
  expect(result.members.west).toBe(result.members.east);
  expect(result.members.east + result.members.west).toBe(result.total);
});

it("requests the higher-error replacement group first when both groups have coverage", async () => {
  const { requests, failures } = await observe("replacement");
  expect(failures).toEqual([]);
  expect(requests).toEqual(["root.gltf", "foreground.gltf", "outer.gltf"]);
});

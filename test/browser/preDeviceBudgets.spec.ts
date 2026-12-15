import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

import { browserFor, closeBrowsers, FIXTURES } from "./browserSession";
import { buildFixturePage } from "./fixturePage";
import { startStaticServer, type StaticServer } from "./server";

const fixturePath = join(FIXTURES, "multipage.copc.laz");

let chromiumInstance: Browser;
let httpServer: StaticServer;
let folder = "";

beforeAll(async () => {
  folder = await buildFixturePage({
    name: "pre-device-budgets",
    entry: {
      fixture: "test/browser/preDeviceBudgetsPage.ts",
      worker: "examples/vtk/copc.worker.ts",
    },
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
    },
  });
  httpServer = await startStaticServer(
    { "/dist": resolve("dist"), "/fixture": folder },
    { "/multipage.copc.laz": fixturePath },
  );
  chromiumInstance = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  await httpServer?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});

it("enforces the point limit before the device is ready", async () => {
  const vertices = 250_000;
  const tab = await chromiumInstance.newPage();
  try {
    await tab.addInitScript(() => {
      navigator.gpu.requestAdapter = () => new Promise(() => {});
    });
    await tab.goto(
      new URL(`/fixture/index.html?points=${vertices}`, httpServer.origin).href,
    );
    const out = tab.locator("output");
    await tab
      .locator("output:is([data-budget],[data-error])")
      .waitFor({ state: "attached" });
    expect(await out.getAttribute("data-error")).toBeNull();
    expect(Number(await out.getAttribute("data-budget"))).toBe(vertices);
  } finally {
    await tab.close();
  }
});

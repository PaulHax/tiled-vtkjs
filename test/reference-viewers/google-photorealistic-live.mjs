import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import { startStaticServer } from "../browser/server.ts";
import { launchHeadlessGpu } from "../browser/headlessGpu.ts";

const key = process.env.GOOGLE_MAPS_API_KEY;
if (!key?.trim()) {
  console.log("Google Maps live check skipped. Root requests: 0.");
} else {
  const rootPath = "/v1/3dtiles/root.json";
  const origin = "https://tile.googleapis.com";
  const directory = await mkdtemp(join(tmpdir(), "google-tiles-live-"));
  let server;
  let gpu;
  let roots = 0;
  let exceeded = false;
  let passed = false;
  try {
    const vtk = resolve("node_modules/@kitware/vtk.js");
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: directory,
        target: "esnext",
        lib: {
          entry: resolve(
            "test/reference-viewers/google-photorealistic-live-page.mjs",
          ),
          fileName: "viewer",
          formats: ["es"],
        },
      },
      resolve: {
        alias: [
          { find: /^@kitware\/vtk\.js\/(.+)$/, replacement: vtk + "/$1.js" },
          { find: "@kitware/vtk.js", replacement: join(vtk, "index.js") },
        ],
      },
    });
    await writeFile(
      join(directory, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><main style="position:relative;width:640px;height:480px"></main><script type="module" src="/viewer.js"></script>',
    );
    server = await startStaticServer({
      "/dist": resolve("dist"),
      "/": directory,
    });
    gpu = await launchHeadlessGpu(chromium);
    const context = await gpu.browser.newContext({
      serviceWorkers: "block",
      viewport: { width: 660, height: 500 },
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === server.origin) return route.continue();
      if (url.origin !== origin) return route.abort("blockedbyclient");
      if (url.pathname === rootPath) {
        if (roots >= 2) {
          exceeded = true;
          return route.abort("blockedbyclient");
        }
        roots += 1;
      }
      return route.continue();
    });
    const page = await context.newPage();
    await page.goto(server.origin);
    await page.waitForFunction(
      () => typeof window.openGoogleLiveView === "function",
    );
    // A bound on the opt-in live transfer and the lifetime of its credentials.
    const deadline = setTimeout(
      () => void context.close().catch(() => {}),
      45_000,
    );
    try {
      await page.evaluate((apiKey) => window.openGoogleLiveView(apiKey), key);
      await page.waitForFunction(() => window.googleLiveViewReady());
      passed = roots > 0 && !exceeded;
    } finally {
      clearTimeout(deadline);
      await context.close().catch(() => {});
    }
  } catch {
    // Transport and browser errors can carry request URLs with credentials.
    process.exitCode = 1;
  } finally {
    await gpu?.close().catch(() => {});
    await server?.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
  if (!passed) process.exitCode = 1;
  console.log(
    "Google Maps live check " +
      (passed ? "passed" : "failed") +
      ". Root requests: " +
      roots +
      ".",
  );
}

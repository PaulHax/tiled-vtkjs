import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";
import {
  launchBenchmarkGpu,
  withMachineLock,
} from "../../../browser/benchmarkGpu.ts";
import { createBenchServer, listen } from "../peers/server.mjs";
import { makeTrack } from "../peers/track.mjs";

const [peerBuild, cacheDir, output] = process.argv
  .slice(2)
  .map((arg) => resolve(arg));
if (!peerBuild || !cacheDir || !output)
  throw new Error("usage: count.mjs <peer-build> <cache-dir> <output-file>");
const width = 1280;
const height = 720;
const poses = makeTrack("terrain").refs;
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
const { alignedCut } = await vite.ssrLoadModule(
  "/test/reference-viewers/architecture/surface/alignedCut.mjs",
);
const proxy = createBenchServer({ cacheDir, roots: [], latencyMs: 0 });
const server = await listen(
  proxy.handler([
    [
      "/maplibre/",
      resolve("test/reference-viewers/node_modules/maplibre-gl/dist"),
    ],
    ["/", peerBuild],
  ]),
);
let gpu;
const rows = [];
try {
  gpu = await launchBenchmarkGpu(chromium);
  for (const dpr of [1, 2]) {
    await withMachineLock(async () => {
      const page = await gpu.browser.newPage({
        viewport: { width, height },
        deviceScaleFactor: dpr,
      });
      try {
        const url =
          "http://127.0.0.1:" +
          server.address().port +
          "/?viewer=maplibre&scene=terrain&dpr=" +
          dpr;
        await page.goto(url);
        await page.waitForFunction(() => window.bench?.ready);
        const adapter = await page.evaluate(() => window.bench.gpuInfo());
        if (!/NVIDIA.*RTX 3000 Ada/i.test(adapter?.renderer ?? "")) {
          throw new Error(
            "MapLibre did not use the RTX: " + JSON.stringify(adapter),
          );
        }
        for (const pitch of [0, 60]) {
          for (const { name, pose: routePose } of poses) {
            const pose = { ...routePose, tilt: pitch };
            // Pose and readiness are explicit. Only tile counts are recorded.
            await page.evaluate((pose) => window.bench.setPose(pose), pose);
            await page.waitForFunction(() => window.bench.idle(), null, {
              timeout: 90_000,
            });
            const mapLibre = await page.evaluate(() =>
              window.bench.surfaceCounts(),
            );
            rows.push({
              name,
              pitch,
              dpr,
              adapter,
              mapLibre,
              alignedCss: alignedCut(pose, dpr, width, height, "css"),
              alignedDevice: alignedCut(pose, dpr, width, height, "device"),
            });
            console.log(
              name,
              pitch,
              dpr,
              mapLibre.renderTiles,
              rows.at(-1).alignedCss.renderTiles,
              rows.at(-1).alignedDevice.renderTiles,
            );
          }
        }
      } finally {
        await page.close();
      }
    });
  }
} finally {
  if (gpu) await gpu.close();
  server.close();
  await vite.close();
  await mkdir(resolve(output, ".."), { recursive: true });
  await writeFile(output, JSON.stringify(rows, null, 2));
}

// CPU profile + long tasks over the Polish zoom + orbit route while the splat city streams.
// usage: node longtasks.mjs <port> <outDir> <name> <reps>
// One browser (shared HTTP cache) with an untimed warm-up run, then <reps> runs, each under
// the exclusive machine lock. Profiles the main thread (SAMPLE_US, default 200) from the
// start of the wheel zoom until the scene is settled after the orbit (40 s max).
// A 30 ms busy loop named __alignMarker right after Profiler.start aligns the profile clock
// with performance.now(); see longtask-attrib.mjs.
import { writeFileSync, mkdirSync, existsSync } from "node:fs";

import { chromium } from "playwright";
import { launchBenchmarkGpu, withMachineLock } from "../hardware.mjs";

const [port, outDir, name, repsArg = "1"] = process.argv.slice(2);
const FOCUS = [455, 365];
mkdirSync(outDir, { recursive: true });

const install = () => {
  const p = globalThis.__probe;
  const host = p.map.host;
  globalThis.__longtasks = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      globalThis.__longtasks.push([e.startTime, e.duration]);
  }).observe({ type: "longtask" });
  globalThis.__marks = [];
  globalThis.__mark = (label) => {
    globalThis.__marks.push([performance.now(), label]);
    return performance.now();
  };
  globalThis.__settled = () => {
    const c = host.diagnostics();
    const ga = p.gaussian.stats(p.renderer);
    const ops = c.members.reduce(
      (n, m) => n + m.governorInputs.work.operations,
      0,
    );
    return (
      ops === 0 &&
      c.submissions.queuedJobs === 0 &&
      !ga.pendingSort &&
      !ga.pendingPreparation &&
      c.governor.regime === "stationary" &&
      !c.governor.activity.inputActive
    );
  };
  globalThis.__alignMarker = function __alignMarker() {
    const t0 = performance.now();
    while (performance.now() - t0 < 30) {}
    return t0;
  };
};

const runOnce = async (browser, outPrefix, profile) => {
  const url = `http://127.0.0.1:${port}/?basemap=jastrzebia-gora`;
  const result = { url, name, started: new Date().toISOString() };
  const context = browser.contexts()[0];
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  const cdp = await context.newCDPSession(page);
  result.glb = { started: 0, finished: 0, ttfbMs: [] };
  page.on("request", (r) => {
    if (/\.glb/.test(r.url())) result.glb.started++;
  });
  page.on("requestfinished", (r) => {
    if (/\.glb/.test(r.url())) {
      result.glb.finished++;
      const t = r.timing();
      result.glb.ttfbMs.push(
        Math.round(t.responseStart - Math.max(0, t.requestStart)),
      );
    }
  });
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    result.adapter = await page.evaluate(async () => {
      const a = await navigator.gpu.requestAdapter();
      return {
        vendor: a.info.vendor,
        architecture: a.info.architecture,
        isFallbackAdapter: a.info.isFallbackAdapter,
        ua: navigator.userAgent,
      };
    });
    await page.waitForFunction(
      () =>
        globalThis.__probe?.datasets().length > 0 &&
        globalThis.__probe.loading() === 0,
      null,
      { timeout: 90_000 },
    );
    await page.evaluate(install);
    const mark = (l) => page.evaluate((x) => globalThis.__mark(x), l);
    const waitSettled = async (maxMs, stableMs) => {
      const s0 = Date.now();
      let since = null;
      while (Date.now() - s0 < maxMs) {
        const ok = await page.evaluate(() => {
          try {
            return globalThis.__settled();
          } catch {
            return false;
          }
        });
        if (ok) {
          since ??= Date.now();
          if (Date.now() - since >= stableMs) return Date.now() - s0;
        } else since = null;
        await page.waitForTimeout(100);
      }
      return null;
    };
    const startProfile = async () => {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", {
        interval: Number(process.env.SAMPLE_US ?? 200),
      });
      await cdp.send("Profiler.start");
      result.alignAt = await page.evaluate(() => globalThis.__alignMarker());
    };
    // PROFILE_FROM=load also covers the initial streaming of the fitted city view.
    const fromLoad = process.env.PROFILE_FROM === "load";
    if (profile && fromLoad) {
      await startProfile();
      await mark("load-profile-start");
    }
    result.initialSettleMs = await waitSettled(90_000, 2000);
    await mark("initial-settled");
    await page.waitForTimeout(800);
    if (profile && !fromLoad) await startProfile();
    const [fx, fy] = FOCUS;
    await mark("zoom-start");
    await page.mouse.move(fx, fy);
    await page.waitForTimeout(200);
    for (let i = 0; i < 75; i++) {
      await page.mouse.wheel(0, -40);
      await page.waitForTimeout(25);
    }
    await mark("zoom-end");
    await page.waitForTimeout(4000);
    result.zoomSettleMs = await waitSettled(40_000, 2500);
    await mark("orbit-start");
    await page.mouse.move(fx, fy);
    await page.mouse.down({ button: "right" });
    for (let i = 1; i <= 30; i++) {
      await page.mouse.move(fx + (120 * i) / 30, fy, { steps: 1 });
      await page.waitForTimeout(33);
    }
    await page.mouse.up({ button: "right" });
    await mark("orbit-end");
    await page.waitForTimeout(2000);
    result.orbitSettleMs = await waitSettled(40_000, 2500);
    await mark("orbit-idle");
    if (profile) {
      const { profile: prof } = await cdp.send("Profiler.stop");
      writeFileSync(`${outPrefix}.cpuprofile`, JSON.stringify(prof));
    }
    Object.assign(
      result,
      await page.evaluate(() => ({
        longtasks: globalThis.__longtasks,
        marks: globalThis.__marks,
        final: (() => {
          const d = globalThis.__probe.datasets()[0].stats();
          return {
            drawn: d.renderer?.drawnTileIds?.length,
            desired: d.desiredTileIds?.length,
          };
        })(),
      })),
    );
  } catch (error) {
    result.error = String(error?.stack ?? error);
    process.exitCode = 1;
    console.log("ERROR", result.error.slice(0, 300));
  } finally {
    writeFileSync(`${outPrefix}.json`, JSON.stringify(result));
    await page.close();
  }
  const lt = result.longtasks ?? [];
  console.log(
    "done",
    outPrefix,
    "longtasks",
    lt.length,
    "total",
    Math.round(lt.reduce((s, x) => s + x[1], 0)),
    "max",
    Math.round(Math.max(0, ...lt.map((x) => x[1]))),
    "final",
    JSON.stringify(result.final),
    "glb",
    result.glb.started,
    "ttfb p50",
    result.glb.ttfbMs.sort((a, b) => a - b)[result.glb.ttfbMs.length >> 1],
  );
};

const gpu = await launchBenchmarkGpu(chromium);
try {
  if (process.env.WARM !== "0")
    await withMachineLock(() =>
      runOnce(gpu.browser, `${outDir}/warm-${name}-${Date.now()}`, false),
    );
  for (let rep = 1; rep <= Number(repsArg); rep++) {
    const prefix = `${outDir}/${name}-r${rep}`;
    if (existsSync(`${prefix}.json`)) continue;
    await withMachineLock(() => runOnce(gpu.browser, prefix, true));
  }
} finally {
  await gpu.close();
}

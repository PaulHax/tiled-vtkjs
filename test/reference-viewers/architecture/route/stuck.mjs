// Repeats the Polish zoom + orbit route in one browser (shared HTTP cache, as the
// pacing-spike driver does) and observes the splat member for OBSERVE_MS after the orbit.
// usage: node stuck.mjs <port> <outDir> <name> <reps> [extraQuery]
// Env: OBSERVE_MS (default 40000), WARM=0 to skip the untimed warm-up run.
// Each run holds the exclusive machine lock for that run only.
// Needs a build with the probe; flag T adds the member selection trace (__memberDbg).
import { writeFileSync, mkdirSync, existsSync } from "node:fs";

import { chromium } from "playwright";
import { launchBenchmarkGpu, withMachineLock } from "../hardware.mjs";

const [port, outDir, name, repsArg = "1", extra = ""] = process.argv.slice(2);
const OBSERVE_MS = Number(process.env.OBSERVE_MS ?? 40000);
const FOCUS = [455, 365];
mkdirSync(outDir, { recursive: true });

const installSampler = () => {
  const p = globalThis.__probe;
  const host = p.map.host;
  const epoch = () => performance.timeOrigin + performance.now();
  const depthOf = (id) => id.split("/").length - 1;
  const S = (globalThis.__samples = []);
  const E = (globalThis.__events = []);
  globalThis.__snapshot = () => {
    const d = p.datasets()[0].stats();
    const c = host.diagnostics();
    const ga = p.gaussian.stats(p.renderer);
    const drawn = d.renderer?.drawnTileIds ?? [];
    const depths = drawn.map(depthOf);
    return {
      t: epoch(),
      regime: c.governor.regime,
      q: c.governor.viewQualityFraction,
      drawnTiles: drawn.length,
      maxDepth: depths.length ? Math.max(...depths) : 0,
      desired: (d.desiredTileIds ?? []).length,
      requested: (d.requestedTileIds ?? []).length,
      qActive: d.queue?.active ?? null,
      qQueued: d.queue?.queued ?? null,
      qPending: d.queue?.workPending ?? null,
      rPendingTiles: d.renderer?.pendingTiles ?? null,
      rPendingJobs: d.renderer?.pendingJobs ?? null,
      ops: c.members.reduce((n, m) => n + m.governorInputs.work.operations, 0),
      subJobs: c.submissions.queuedJobs,
      displayed: ga.displayedSplats,
      pendingSort: ga.pendingSort,
      pendingPrep: ga.pendingPreparation,
      inputActive: c.governor.activity.inputActive,
      passes: d.selectionPasses,
      memoryConstrained: d.memoryConstrained,
      blockedGroups: d.blockedGroups,
    };
  };
  p.map.onPresentation(() => {
    try {
      S.push(globalThis.__snapshot());
    } catch (e) {
      S.push({ t: epoch(), err: String(e) });
    }
  });
  // Per-tile state transitions every 20 ms: D desired, R requested, q<x> queue status, S submitted, P drawn.
  const T = (globalThis.__tileTrace = []);
  let last = new Map();
  setInterval(() => {
    let d;
    try {
      d = p.datasets()[0].stats();
    } catch {
      return;
    }
    const now = new Map();
    const add = (id, s) => now.set(id, (now.get(id) ?? "") + s);
    for (const id of d.desiredTileIds ?? []) add(id, "D");
    for (const id of d.requestedTileIds ?? []) add(id, "R");
    for (const e of d.queue?.entries ?? []) add(e.id, "q" + e.status[0]);
    for (const id of d.renderer?.submittedTileIds ?? []) add(id, "S");
    for (const id of d.renderer?.drawnTileIds ?? []) add(id, "P");
    const t = epoch();
    for (const [id, s] of now) if (last.get(id) !== s) T.push([t, id, s]);
    for (const [id] of last) if (!now.has(id)) T.push([t, id, ""]);
    last = now;
  }, 20);
  const G = (globalThis.__grabs = []);
  globalThis.__grab = async (tag) => {
    const t = epoch();
    const { width, height, data } = await host.readColorPixels();
    const w = 480,
      h = 320;
    const x0 = Math.max(0, Math.min(width - w, 455 - w / 2)),
      y0 = Math.max(0, Math.min(height - h, 365 - h / 2));
    const rgb = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = ((y0 + y) * width + x0 + x) * 4,
          o = (y * w + x) * 3;
        rgb[o] = data[i];
        rgb[o + 1] = data[i + 1];
        rgb[o + 2] = data[i + 2];
      }
    let bin = "";
    for (let i = 0; i < rgb.length; i += 0x8000)
      bin += String.fromCharCode.apply(null, rgb.subarray(i, i + 0x8000));
    G.push({ t, tag, w, h, b64: btoa(bin) });
  };
  globalThis.__mark = (label) => {
    E.push({ t: epoch(), label });
    return epoch();
  };
  globalThis.__settled = () => {
    const s = globalThis.__snapshot();
    return (
      s.ops === 0 &&
      s.subJobs === 0 &&
      !s.pendingSort &&
      !s.pendingPrep &&
      s.regime === "stationary" &&
      !s.inputActive
    );
  };
};

const runOnce = async (browser, outPrefix, observe) => {
  const url = `http://127.0.0.1:${port}/?basemap=jastrzebia-gora${extra}`;
  const result = {
    url,
    name,
    started: new Date().toISOString(),
    events: [],
    requests: [],
    shots: [],
  };
  const page = await browser.contexts()[0].newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  const t0 = Date.now();
  page.on("request", (r) => {
    if (/\.glb/.test(r.url()))
      result.requests.push([
        Date.now() - t0,
        "start",
        r.url().split("/").slice(-2).join("/"),
      ]);
  });
  page.on("requestfailed", (r) => {
    if (/\.glb/.test(r.url()))
      result.requests.push([
        Date.now() - t0,
        "fail",
        r.url().split("/").slice(-2).join("/"),
        r.failure()?.errorText,
      ]);
  });
  page.on("requestfinished", (r) => {
    if (/\.glb/.test(r.url()))
      result.requests.push([
        Date.now() - t0,
        "done",
        r.url().split("/").slice(-2).join("/"),
      ]);
  });
  page.on("pageerror", (e) => console.log("pageerror", e.message));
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
    await page.evaluate(installSampler);
    const mark = async (label) => {
      const t = await page.evaluate((l) => globalThis.__mark(l), label);
      result.events.push({ t, label, node: Date.now() - t0 });
    };
    const shot = async (tag) => {
      await page.evaluate((t) => globalThis.__grab(t), tag);
    };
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
    const [fx, fy] = FOCUS;
    result.initialSettleMs = await waitSettled(90_000, 2000);
    await page.waitForTimeout(800);
    await mark("fitted");
    // Zoom, as pacing.mjs: 75 x -40 at 25 ms, 4 s, settle (40 s max, 2.5 s stable).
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
    await page.waitForTimeout(800);
    await mark("zoom-ref");
    await shot("zoomref");
    // Orbit, as pacing.mjs: right drag 120 px in 30 moves, 33 ms apart.
    await mark("orbit-start");
    await page.mouse.move(fx, fy);
    await page.mouse.down({ button: "right" });
    for (let i = 1; i <= 30; i++) {
      await page.mouse.move(fx + (120 * i) / 30, fy, { steps: 1 });
      await page.waitForTimeout(33);
    }
    await page.mouse.up({ button: "right" });
    await mark("orbit-end");
    // Observe: grab every 2 s and dump member state every 5 s until OBSERVE_MS after the orbit.
    const end = Date.now() + observe;
    result.inspect = [];
    let k = 0;
    while (Date.now() < end) {
      await shot(`obs${k}`);
      if (k % 5 === 4)
        result.inspect.push(
          await page.evaluate(
            () => globalThis.__memberDbg?.inspect?.() ?? null,
          ),
        );
      k++;
      await page.waitForTimeout(2000);
    }
    await mark("orbit-final");
    await shot("orbitfinal");
    result.final = await page.evaluate(() => globalThis.__snapshot());
    result.finalInspect = await page.evaluate(
      () => globalThis.__memberDbg?.inspect?.() ?? null,
    );
    const since = result.events.find((e) => e.label === "zoom-start").t;
    Object.assign(
      result,
      await page.evaluate((since) => {
        const D = globalThis.__memberDbg;
        return {
          samples: globalThis.__samples,
          pageEvents: globalThis.__events,
          shots: globalThis.__grabs,
          tileTrace: globalThis.__tileTrace.filter((x) => x[0] >= since),
          passes: D ? D.passes.filter((x) => x.t >= since) : null,
          dbgEvents: D ? D.events.filter((x) => x[0] >= since) : null,
          skipped: D?.skipped ?? null,
        };
      }, since),
    );
  } catch (error) {
    result.error = String(error?.stack ?? error);
    process.exitCode = 1;
    console.log("ERROR", result.error.slice(0, 300));
  } finally {
    writeFileSync(`${outPrefix}.json`, JSON.stringify(result));
    await page.close();
  }
  const f = result.final ?? {};
  console.log(
    "done",
    outPrefix,
    "drawn",
    f.drawnTiles,
    "maxDepth",
    f.maxDepth,
    f.drawnTiles === 1 && f.maxDepth === 0 ? "STUCK" : "",
    new Date().toISOString(),
  );
};

const gpu = await launchBenchmarkGpu(chromium);
try {
  if (process.env.WARM !== "0")
    await withMachineLock(() =>
      runOnce(gpu.browser, `${outDir}/warm-${name}-${Date.now()}`, 5000),
    );
  for (let rep = 1; rep <= Number(repsArg); rep++) {
    const prefix = `${outDir}/${name}-r${rep}`;
    if (existsSync(`${prefix}.json`)) continue;
    await withMachineLock(() => runOnce(gpu.browser, prefix, OBSERVE_MS));
  }
} finally {
  await gpu.close();
}

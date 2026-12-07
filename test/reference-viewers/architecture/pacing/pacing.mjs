// Frame pacing and sharpness routes on the real GPU.
// usage: node pacing.mjs <port-or-origin> <outDir> <route: polish|lux|ams> <reps> <variantsJson>
//   variantsJson: [{"name":"base","query":""},{"name":"free","query":"&loop=free"}, ...]
// One headless Windows Chrome (NVIDIA) per invocation, shared browser context
// so the HTTP cache is shared: one untimed warm-up run of the first variant,
// then <reps> rounds over all variants, alternating forward/reverse order.
import { writeFileSync, mkdirSync, existsSync } from "node:fs";

import { chromium } from "playwright";
import { startChromeTrace } from "./chromeTrace.mjs";
import { launchBenchmarkGpu, withMachineLock } from "../hardware.mjs";

const [port, outDir, route, repsArg = "3", variantsJson] =
  process.argv.slice(2);
const variants = JSON.parse(variantsJson);
const reps = Number(repsArg);
const readbacksDuringInput = process.env.TILED_VTKJS_GPU_READBACKS !== "0";
mkdirSync(outDir, { recursive: true });

const ROUTES = {
  polish: { path: "/?basemap=jastrzebia-gora", focus: [455, 365] },
  lux: { path: "/?", focus: [640, 360] },
  ams: { path: "/?basemap=amsterdam", focus: [640, 360] },
};
const R = ROUTES[route];

const installSampler = () => {
  const p = globalThis.__probe;
  const host = p.map.host;
  const S = (globalThis.__samples = []);
  const gpu = (globalThis.__gpuTimes = []);
  host.onGpuFrameTimes((times) =>
    gpu.push({ t: performance.timeOrigin + performance.now(), ...times }),
  );
  const RAF = (globalThis.__raf = []);
  const F = (globalThis.__frames = []);
  const E = (globalThis.__events = []);
  const epoch = () => performance.timeOrigin + performance.now();
  const depthOf = (id) => id.split("/").length - 1;
  globalThis.__snapshot = () => {
    const c = host.diagnostics();
    const sets = p.datasets().map((d) => ({ kind: d.kind, s: d.stats() }));
    const tiles = sets.filter((d) => d.kind === "tiles").map((d) => d.s);
    const drawn = tiles
      .flatMap((s) => s.renderer?.drawnTileIds ?? [])
      .map(depthOf);
    const loop = p.map.frameLoopStats?.() ?? null;
    return {
      t: epoch(),
      moving: c.motion.moving,
      effSse: tiles.map((s) => s.maximumScreenSpaceErrorPx),
      drawnTiles: drawn.length,
      maxDepth: drawn.length ? Math.max(...drawn) : 0,
      displayed: tiles.reduce(
        (sum, s) => sum + (s.renderer?.drawnSplats ?? 0),
        0,
      ),
      pointCount: sets
        .filter(({ kind }) => kind === "points")
        .reduce((sum, { s }) => sum + (s.renderer?.drawnPoints ?? 0), 0),
      pointDiameters: sets
        .filter(({ kind }) => kind === "points")
        .map(({ s }) => s.renderer?.diameterCssPx),
      actorCount: p.renderer.getActors().length,
      ops: Number(c.workPending) + host.resources.requests.stats().pending,
      uploadJobsPending: host.resources.uploads.pending,
      pendingUploads: globalThis.__pendingUploads?.(),
      inputActive: c.motion.held,
      inFlight: host.gpuTelemetry().framesInFlight,
      loopSkips: loop?.inFlightSkips ?? null,
      loopTicks: loop?.ticks ?? null,
      surface: p.map.diagnostics(),
      cam: p.renderer.getActiveCamera().getPosition(),
    };
  };
  const origR = host.render;
  host.render = (tick) => {
    const t = performance.now();
    const r = origR(tick);
    if (r) {
      const g = host.gpuTelemetry();
      F.push({
        raf: performance.timeOrigin + tick.timestamp,
        t: performance.timeOrigin + t,
        cpu: r.cpuPrepareMs + r.cpuSubmitMs,
        cpuSubmitMs: r.cpuSubmitMs,
        surfaceLayerMs: r.surfaceLayerMs,
        uploadMs: r.uploadMs,
        wait: g.lastCompletionMs,
        inFlight: g.framesInFlight,
        up: r.uploadsPending,
        mode: "free",
      });
    }
    return r;
  };
  p.map.onPresentation(() => {
    try {
      S.push(globalThis.__snapshot());
    } catch (e) {
      S.push({ t: epoch(), err: String(e) });
    }
  });
  let last = null;
  const loop = (ts) => {
    if (last !== null) RAF.push([performance.timeOrigin + ts, ts - last]);
    last = ts;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  const G = (globalThis.__grabs = []);
  const CROP = globalThis.__crop;
  globalThis.__grab = async (tag, full = false) => {
    const t = epoch();
    const img = await host.readColorPixels();
    const { width, height, data } = img;
    const w = full ? width : CROP.w,
      h = full ? height : CROP.h;
    const x0 = full ? 0 : Math.max(0, Math.min(width - w, CROP.cx - w / 2));
    const y0 = full ? 0 : Math.max(0, Math.min(height - h, CROP.cy - h / 2));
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
    G.push({ t, done: epoch(), tag, w, h, b64: btoa(bin) });
  };
  let grabTimer = null;
  globalThis.__grabEvery = (tag) => {
    clearTimeout(grabTimer);
    const start = epoch();
    let busy = false;
    const tick = async () => {
      if (!busy) {
        busy = true;
        try {
          await globalThis.__grab(tag);
        } catch (e) {
          G.push({ t: epoch(), tag, err: String(e) });
        }
        busy = false;
      }
      grabTimer = setTimeout(tick, epoch() - start < 9000 ? 250 : 1000);
    };
    tick();
  };
  globalThis.__grabStop = () => clearTimeout(grabTimer);
  globalThis.__takeGrabs = () => G.splice(0, G.length);
  globalThis.__mark = (label) => {
    performance.mark("route:" + label);
    E.push({ t: epoch(), label });
    return epoch();
  };
  globalThis.__settled = () => {
    const s = globalThis.__snapshot();
    return s.ops === 0 && !s.uploadJobsPending && !s.moving && !s.inputActive;
  };
};

const runOnce = async (context, variant, outPrefix) => {
  const origin =
    port.startsWith("https://") || port.startsWith("http://")
      ? port
      : "http://127.0.0.1:" + port;
  const url = new URL(R.path + variant.query, origin).href;
  const result = {
    url,
    route,
    variant: variant.name,
    readbacksDuringInput,
    started: new Date().toISOString(),
    events: [],
    shots: [],
    requests: [],
  };
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  const onReq = (rq) =>
    result.requests.push({
      t: Date.now(),
      url: rq.url().slice(0, 160),
      kind: "start",
    });
  const onFail = (rq) =>
    result.requests.push({
      t: Date.now(),
      url: rq.url().slice(0, 160),
      kind: "fail",
      error: rq.failure()?.errorText,
    });
  page.on("request", onReq);
  page.on("requestfailed", onFail);
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  let stopTrace;
  try {
    await page.addInitScript(() => {
      globalThis.__pipelineTimes = [];
      globalThis.__longtasks = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries())
          globalThis.__longtasks.push([
            performance.timeOrigin + entry.startTime,
            entry.duration,
          ]);
      }).observe({ type: "longtask", buffered: true });
      for (const method of [
        "createRenderPipeline",
        "createRenderPipelineAsync",
      ]) {
        const create = GPUDevice.prototype[method];
        if (!create) continue;
        GPUDevice.prototype[method] = function (descriptor) {
          const start = performance.now();
          try {
            return create.call(this, descriptor);
          } finally {
            globalThis.__pipelineTimes.push({
              t: performance.timeOrigin + start,
              ms: performance.now() - start,
              label: descriptor.label,
              method,
            });
          }
        };
      }
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    result.adapter = await page.evaluate(async () => {
      const a = await navigator.gpu.requestAdapter();
      return {
        vendor: a.info.vendor,
        architecture: a.info.architecture,
        description: a.info.description,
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
    await page.evaluate(
      (crop) => {
        globalThis.__crop = crop;
      },
      { cx: R.focus[0], cy: R.focus[1], w: 480, h: 320 },
    );
    await page.evaluate(installSampler);
    const mark = async (label) => {
      const t = await page.evaluate((l) => globalThis.__mark(l), label);
      result.events.push({ t, label, node: Date.now() });
    };
    const flush = async () =>
      result.shots.push(
        ...(await page.evaluate(() => globalThis.__takeGrabs())),
      );
    const shot = async (tag, full) => {
      await page.evaluate(([t, f]) => globalThis.__grab(t, f), [tag, full]);
      await flush();
    };
    const waitSettled = async (maxMs, stableMs) => {
      const t0 = Date.now();
      let since = null;
      while (Date.now() - t0 < maxMs) {
        const ok = await page.evaluate(() => {
          try {
            return globalThis.__settled();
          } catch {
            return false;
          }
        });
        if (ok) {
          since ??= Date.now();
          if (Date.now() - since >= stableMs) return Date.now() - t0;
        } else since = null;
        await page.waitForTimeout(100);
      }
      return null;
    };
    const [fx, fy] = R.focus;
    const phase = async (name, gesture) => {
      await mark(`${name}-start`);
      if (readbacksDuringInput)
        await page.evaluate((t) => globalThis.__grabEvery(t), name);
      await gesture();
      await mark(`${name}-end`);
      await page.waitForTimeout(4000);
      result[`${name}SettleMs`] = await waitSettled(40_000, 2500);
      await page.evaluate(() => globalThis.__grabStop());
      await page.waitForTimeout(300);
      await flush();
      await page.waitForTimeout(500);
      await mark(`${name}-ref`);
      await shot(`${name}ref`, false);
      await shot(`${name}full`, true);
    };
    const wheel = async (steps, delta, gap) => {
      await page.mouse.move(fx, fy);
      await page.waitForTimeout(200);
      for (let i = 0; i < steps; i++) {
        await page.mouse.wheel(0, delta);
        await page.waitForTimeout(gap);
      }
    };
    const drag = async (button, dx, dy, moves, gap) => {
      await page.mouse.move(fx, fy);
      await page.mouse.down({ button });
      for (let i = 1; i <= moves; i++) {
        await page.mouse.move(fx + (dx * i) / moves, fy + (dy * i) / moves, {
          steps: 1,
        });
        await page.waitForTimeout(gap);
      }
      await page.mouse.up({ button });
    };
    const orbitFor = async (ms, amplitude) => {
      await page.mouse.move(fx, fy);
      await page.mouse.down({ button: "right" });
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const ph = ((Date.now() - t0) / 4000) * 2 * Math.PI;
        await page.mouse.move(
          fx + amplitude * Math.sin(ph),
          fy + 20 * Math.sin(ph * 0.5),
          { steps: 1 },
        );
        await page.waitForTimeout(16);
      }
      await page.mouse.up({ button: "right" });
    };
    result.initialSettleMs = await waitSettled(90_000, 2000);
    await page.waitForTimeout(800);
    await mark("fitted");
    await shot("fitted", false);
    if (
      process.env.TILED_VTKJS_GPU_TRACE === "1" &&
      !outPrefix.includes("/warm-")
    )
      stopTrace = await startChromeTrace(context, page);
    if (route === "polish") {
      await phase("zoom", () => wheel(75, -40, 25));
      await phase("orbit", () => drag("right", 120, 0, 30, 33));
    } else if (route === "lux") {
      await phase("pan", () => drag("left", -360, 120, 60, 33));
      await phase("zoom", () => wheel(30, -40, 25));
    } else {
      await phase("orbit", () => orbitFor(4000, 140));
    }
    result.final = await page.evaluate(() => globalThis.__snapshot());
    Object.assign(
      result,
      await page.evaluate(() => ({
        samples: globalThis.__samples,
        gpuTimes: globalThis.__gpuTimes,
        pipelineTimes: globalThis.__pipelineTimes,
        raf: globalThis.__raf,
        frames: globalThis.__frames,
        longtasks: globalThis.__longtasks,
        pageEvents: globalThis.__events,
        loop: globalThis.__probe.map.frameLoopStats?.() ?? null,
        telemetry: globalThis.__probe.map.host.gpuTelemetry(),
      })),
    );
  } catch (error) {
    result.error = String(error?.stack ?? error);
    process.exitCode = 1;
    console.log("ERROR", variant.name, result.error.slice(0, 300));
  } finally {
    if (stopTrace) {
      try {
        result.trace = await stopTrace(`${outPrefix}.trace.json.gz`);
      } catch (error) {
        result.traceError = String(error);
        process.exitCode = 1;
      }
    }
    page.off("request", onReq);
    page.off("requestfailed", onFail);
    writeFileSync(`${outPrefix}.json`, JSON.stringify(result));
    await page.close();
  }
  console.log(
    "done",
    outPrefix,
    result.frames?.length ?? 0,
    "frames",
    result.shots.length,
    "shots",
    result.error ? "ERROR" : "",
  );
};

// The exclusive machine lock is held for one route run at a time.

const gpu = await launchBenchmarkGpu(chromium);
try {
  const context = await gpu.browser.newContext({
    ignoreHTTPSErrors: /^https:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(port),
  });
  await withMachineLock(() =>
    runOnce(
      context,
      variants[0],
      `${outDir}/warm-${variants[0].name}-${Date.now()}`,
    ),
  );
  for (let rep = 1; rep <= reps; rep++) {
    const order = rep % 2 ? variants : [...variants].reverse();
    for (const v of order) {
      const prefix = `${outDir}/${v.name}-r${rep}`;
      if (existsSync(`${prefix}.json`)) continue;
      await withMachineLock(() => runOnce(context, v, prefix));
    }
  }
} finally {
  await gpu.close();
}

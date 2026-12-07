// Polish city close-zoom route on the real GPU.
// usage: node route.mjs <pageUrl|port> <outPrefix> [mode] [extraQuery]
//   pageUrl: full URL of a page whose sceneExplorer build exposes globalThis.__probe (see build-variant.mjs).
//   A bare port means http://127.0.0.1:<port>/?basemap=jastrzebia-gora.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { chromium } from "playwright";
import { launchBenchmarkGpu } from "../hardware.mjs";

const [port, outPrefix, mode = "timing", extra = ""] = process.argv.slice(2);
mkdirSync(dirname(outPrefix), { recursive: true });
const ZOOM_AT = JSON.parse(process.env.ZOOM_AT ?? "[455,365]");
const ZOOM_STEPS = Number(process.env.ZOOM_STEPS ?? 75);
const ZOOM_DELTA = Number(process.env.ZOOM_DELTA ?? -34);
const ZOOM_GAP = Number(process.env.ZOOM_GAP ?? 25);
const ORBIT_PX = Number(process.env.ORBIT_PX ?? 120);
const url = /^https?:/.test(port)
  ? port + extra
  : `http://127.0.0.1:${port}/?basemap=jastrzebia-gora${extra}`;

const installSampler = () => {
  const p = globalThis.__probe;
  const host = p.map.host;
  const S = (globalThis.__samples = []);
  const R = (globalThis.__raf = []);
  const F = (globalThis.__frames = []);
  const E = (globalThis.__events = []);
  const epoch = () => performance.timeOrigin + performance.now();
  const depthOf = (id) => id.split("/").length - 1;
  globalThis.__snapshot = () => {
    const d = p.datasets()[0].stats();
    const c = host.diagnostics();
    const g = c.governor;
    const ga = p.gaussian.stats(p.renderer);
    const drawn = d.renderer?.drawnTileIds ?? [];
    const depths = drawn.map(depthOf);
    const desired = (d.desiredTileIds ?? []).map(depthOf);
    const basemap = c.members.find((m) => m.id === "basemap");
    const cam = p.renderer.getActiveCamera().getPosition();
    return {
      t: epoch(),
      regime: g.regime,
      q: g.viewQualityFraction,
      memberQ: d.allocation.qualityFraction,
      effSse: d.effectiveScreenSpaceErrorPx,
      owed: g.emergency.owed,
      suspended: g.emergency.suspended,
      adj: g.lastAdjustment
        ? `${g.lastAdjustment.reason}:${g.lastAdjustment.direction}:${(+g.lastAdjustment.toFraction).toFixed(3)}`
        : null,
      adjAt: g.lastAdjustment?.atMs ?? null,
      workPending: g.activity.workPending,
      inputActive: g.activity.inputActive,
      cameraStable: g.activity.cameraStable,
      tileOps: g.physicalTileOperations,
      target: g.targetFrameTimeMs,
      estimate: g.estimateMs,
      drawnTiles: drawn.length,
      maxDepth: depths.length ? Math.max(...depths) : 0,
      meanDepth: depths.length
        ? depths.reduce((a, b) => a + b, 0) / depths.length
        : 0,
      desiredTiles: desired.length,
      desiredMaxDepth: desired.length ? Math.max(...desired) : 0,
      desiredMeanDepth: desired.length
        ? desired.reduce((a, b) => a + b, 0) / desired.length
        : 0,
      selected: d.selectedTiles,
      requested: d.requestedTiles,
      qActive: d.queue?.active ?? 1,
      qQueued: d.queue?.queued ?? 1,
      qReady: d.queue?.ready ?? 0,
      qPending: d.queue?.workPending ?? true,
      rPendingTiles: d.renderer?.pendingTiles ?? 1,
      rPendingJobs: d.renderer?.pendingJobs ?? 1,
      resource: d.resourceState?.status,
      memConstrained: d.memoryConstrained,
      budget: d.allocation.memoryBudgetBytes,
      displayed: ga.displayedSplats,
      visibleSplats: ga.visibleSplats,
      resident: ga.residentSplats,
      pendingSort: ga.pendingSort,
      pendingPrep: ga.pendingPreparation,
      sortMs: ga.sortMs,
      sortCount: ga.sortCount,
      presRev: ga.presentationRevision,
      rebuilds: ga.frontierRebuilds,
      depthSort: ga.depthSort,
      subJobs: c.submissions.queuedJobs,
      subBytes: c.submissions.queuedBytes,
      subAdmJobs: c.submissions.lastFrameAdmittedJobs,
      subAdmBytes: c.submissions.lastFrameAdmittedBytes,
      subMs: c.submissions.lastFrameElapsedMs,
      basemapOps: basemap?.governorInputs.work.operations ?? null,
      camZ: cam[2],
    };
  };
  const origRender = host.render;
  host.render = (tick) => {
    const start = epoch();
    const report = origRender(tick);
    if (!report) return report;
    F.push({
      t: start,
      end: epoch(),
      frame: report.frame,
      prep: report.cpuPrepareMs,
      submit: report.cpuSubmitMs,
      wait: report.queueWaitMs,
      upl: report.managedUploadBytes,
      uploadsPending: report.uploadsPending,
    });
    return report;
  };
  const C = (globalThis.__collapses = []);
  let prevFull = null;
  const full = () => ({
    t: epoch(),
    member: p.datasets()[0].stats(),
    coord: host.diagnostics(),
    gauss: p.gaussian.stats(p.renderer),
    memory: p.memory.stats(),
  });
  p.map.onPresentation((ts, intervalMs) => {
    let s;
    try {
      s = globalThis.__snapshot();
    } catch (e) {
      s = { t: epoch(), err: String(e) };
    }
    s.interval = intervalMs;
    const prev = S[S.length - 1];
    S.push(s);
    if (globalThis.__diag)
      try {
        const now = full();
        if (
          prev &&
          prev.displayed > 50000 &&
          s.displayed < prev.displayed * 0.5 &&
          C.length < 6
        )
          C.push({ before: prevFull, after: now });
        prevFull = now;
      } catch {}
  });
  let last = null;
  const loop = (ts) => {
    if (last !== null) R.push([performance.timeOrigin + ts, ts - last]);
    last = ts;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  // TRACE=1: per-tile state transitions, sampled every 20 ms and on every presentation.
  const T = (globalThis.__tileTrace = []);
  const P = (globalThis.__pubTrace = []);
  if (globalThis.__trace) {
    let last = new Map();
    let lastRev = null,
      lastSortCount = null,
      lastPending = null;
    const traceTick = () => {
      let d, ga;
      try {
        d = p.datasets()[0].stats();
        ga = p.gaussian.stats(p.renderer);
      } catch {
        return;
      }
      const now = new Map();
      const add = (id, state) => now.set(id, (now.get(id) ?? "") + state);
      for (const id of d.desiredTileIds ?? []) add(id, "D");
      for (const id of d.requestedTileIds ?? []) add(id, "R");
      for (const e of d.queue?.entries ?? []) add(e.id, "q" + e.status[0]);
      for (const id of d.renderer?.submittedTileIds ?? []) add(id, "S");
      for (const id of d.renderer?.drawnTileIds ?? []) add(id, "P");
      const t = epoch();
      for (const [id, s] of now) if (last.get(id) !== s) T.push([t, id, s]);
      for (const [id] of last) if (!now.has(id)) T.push([t, id, ""]);
      last = now;
      if (
        ga.presentationRevision !== lastRev ||
        ga.sortCount !== lastSortCount ||
        ga.pendingSort !== lastPending
      ) {
        P.push([
          t,
          ga.presentationRevision,
          ga.sortCount,
          ga.sortMs,
          ga.pendingSort,
          ga.pendingPreparation,
          ga.displayedSplats,
          d.renderer?.pendingTiles,
          d.renderer?.pendingJobs,
        ]);
        lastRev = ga.presentationRevision;
        lastSortCount = ga.sortCount;
        lastPending = ga.pendingSort;
      }
    };
    setInterval(traceTick, 20);
    p.map.onPresentation(traceTick);
  }
  const G = (globalThis.__grabs = []);
  const CROP = globalThis.__crop;
  globalThis.__grab = async (tag) => {
    const t = epoch();
    const img = await host.readColorPixels();
    const { width, height, data } = img;
    const x0 = Math.max(0, Math.min(width - CROP.w, CROP.cx - CROP.w / 2)),
      y0 = Math.max(0, Math.min(height - CROP.h, CROP.cy - CROP.h / 2));
    const rgb = new Uint8Array(CROP.w * CROP.h * 3);
    for (let y = 0; y < CROP.h; y++)
      for (let x = 0; x < CROP.w; x++) {
        const i = ((y0 + y) * width + x0 + x) * 4,
          o = (y * CROP.w + x) * 3;
        rgb[o] = data[i];
        rgb[o + 1] = data[i + 1];
        rgb[o + 2] = data[i + 2];
      }
    let bin = "";
    for (let i = 0; i < rgb.length; i += 0x8000)
      bin += String.fromCharCode.apply(null, rgb.subarray(i, i + 0x8000));
    G.push({
      t,
      done: epoch(),
      tag,
      w: CROP.w,
      h: CROP.h,
      full: [width, height],
      b64: btoa(bin),
    });
  };
  let grabTimer = null;
  globalThis.__grabEvery = (tag, fastMs, fastFor, slowMs) => {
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
      grabTimer = setTimeout(tick, epoch() - start < fastFor ? fastMs : slowMs);
    };
    tick();
  };
  globalThis.__grabStop = () => clearTimeout(grabTimer);
  globalThis.__takeGrabs = () => G.splice(0, G.length);
  globalThis.__mark = (label) => E.push({ t: epoch(), label });
  globalThis.__settled = () => {
    const s = globalThis.__snapshot();
    return (
      !s.qPending &&
      s.rPendingTiles === 0 &&
      s.rPendingJobs === 0 &&
      !s.pendingSort &&
      !s.pendingPrep &&
      s.subJobs === 0 &&
      s.regime === "stationary" &&
      s.qActive === 0 &&
      s.qQueued === 0
    );
  };
};

const gpu = await launchBenchmarkGpu(chromium);
const result = {
  url,
  mode,
  port,
  started: new Date().toISOString(),
  events: [],
  shots: [],
  env: { ZOOM_AT, ZOOM_STEPS, ZOOM_DELTA, ZOOM_GAP, ORBIT_PX },
};
try {
  const context = await gpu.browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  result.console = [];
  page.on("console", (m) => {
    if (result.console.length < 400)
      result.console.push({ type: m.type(), text: m.text().slice(0, 500) });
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
    { timeout: 60_000 },
  );
  result.network = [];
  if (process.env.TRACE) {
    page.on("requestfinished", (request) => {
      const url = request.url();
      if (!/\.glb|tileset\.json|subtree/.test(url)) return;
      const t = request.timing();
      result.network.push({
        url,
        start: t.startTime,
        requestStart: t.requestStart,
        responseStart: t.responseStart,
        responseEnd: t.responseEnd,
      });
    });
    page.on("requestfailed", (request) =>
      result.network.push({
        url: request.url(),
        failed: request.failure()?.errorText,
      }),
    );
  }
  await page.evaluate(
    ({ diag, trace, crop }) => {
      globalThis.__diag = diag;
      globalThis.__trace = trace;
      globalThis.__crop = crop;
    },
    {
      diag: !!process.env.DIAG,
      trace: !!process.env.TRACE,
      crop: { cx: ZOOM_AT[0], cy: ZOOM_AT[1], w: 480, h: 320 },
    },
  );
  await page.evaluate(installSampler);
  const viewer = await page.evaluate(() => {
    const r = document.querySelector("#viewer").getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  result.viewer = viewer;
  const mark = async (label) => {
    const t = await page.evaluate((l) => {
      globalThis.__mark(l);
      return performance.timeOrigin + performance.now();
    }, label);
    result.events.push({ t, label });
    console.log(label, new Date().toISOString());
    return t;
  };
  const flush = async () => {
    const g = await page.evaluate(() => globalThis.__takeGrabs());
    result.shots.push(...g);
  };
  const shot = async (tag) => {
    await page.evaluate((t) => globalThis.__grab(t), tag);
    await flush();
  };
  const startGrabs = (tag) =>
    page.evaluate((t) => globalThis.__grabEvery(t, 250, 9000, 1000), tag);
  const stopGrabs = async () => {
    await page.evaluate(() => globalThis.__grabStop());
    await page.waitForTimeout(300);
    await flush();
  };
  const waitSettled = async (maxMs, stableMs = 1500) => {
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
  // Phase 0: initial load settle.
  result.initialSettleMs = await waitSettled(90_000, 2000);
  await page.waitForTimeout(1000);
  await mark("fitted");
  await shot("fitted");
  // Phase 1: wheel zoom into the town.
  await page.mouse.move(ZOOM_AT[0], ZOOM_AT[1]);
  await page.waitForTimeout(300);
  await mark("zoom-start");
  await startGrabs("zoom");
  for (let i = 0; i < ZOOM_STEPS; i++) {
    await page.mouse.wheel(0, ZOOM_DELTA);
    await page.waitForTimeout(ZOOM_GAP);
  }
  await mark("zoom-end");
  // Hold: sample for 6 s, then wait for settle.
  const hold = async (tag, ms) => {
    await page.waitForTimeout(ms);
  };
  await hold("zoomhold", 6000);
  result.zoomSettleAfterHoldMs = await waitSettled(60_000, 3000);
  await stopGrabs();
  await page.waitForTimeout(500);
  await mark("zoom-ref");
  await shot("zoomref");
  // Phase 2: small orbit with the right button.
  await mark("orbit-start");
  await startGrabs("orbit");
  await page.mouse.down({ button: "right" });
  for (let i = 1; i <= 30; i++) {
    await page.mouse.move(ZOOM_AT[0] + (ORBIT_PX * i) / 30, ZOOM_AT[1], {
      steps: 1,
    });
    await page.waitForTimeout(33);
  }
  await page.mouse.up({ button: "right" });
  await mark("orbit-end");
  await hold("orbithold", 6000);
  result.orbitSettleAfterHoldMs = await waitSettled(60_000, 3000);
  await stopGrabs();
  await page.waitForTimeout(500);
  await mark("orbit-ref");
  await shot("orbitref");
  result.final = await page.evaluate(() => globalThis.__snapshot());
  const dump = await page.evaluate(() => ({
    tileTrace: globalThis.__tileTrace,
    pubTrace: globalThis.__pubTrace,
    collapses: globalThis.__collapses,
    samples: globalThis.__samples,
    raf: globalThis.__raf,
    frames: globalThis.__frames,
    events: globalThis.__events,
  }));
  Object.assign(result, dump);
} catch (error) {
  result.error = String(error?.stack ?? error);
  process.exitCode = 1;
  console.log("ERROR", result.error);
} finally {
  writeFileSync(`${outPrefix}.json`, JSON.stringify(result));
  await gpu.close();
}
console.log(
  "done",
  outPrefix,
  result.samples?.length,
  "samples",
  result.shots.length,
  "shots",
);

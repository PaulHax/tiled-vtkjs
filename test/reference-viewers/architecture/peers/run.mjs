import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import sharp from "sharp";
import { isPublishedIdle, waitForPublishedIdle } from "../browserWaits.mjs";
import {
  launchBenchmarkGpu,
  withMachineLock,
} from "../../../browser/benchmarkGpu.ts";
import { createHttpCache } from "../../../browser/httpCache.ts";
import { createBenchServer, createSharedLink, listen } from "./server.mjs";
import {
  ecefToGeodetic,
  makeTrack,
  cityStreet,
  terrainExtremes,
  makeRecordedTrack,
  poseAt,
} from "./track.mjs";
import { startChromeTrace } from "../pacing/chromeTrace.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const EVIDENCE = resolve(
  process.env.TILED_VTKJS_PEER_DATA ?? join(here, "data"),
);

const { values: params } = parseArgs({
  options: {
    scene: { type: "string" },
    "city-street": { type: "boolean" },
    "terrain-parity": { type: "boolean" },
    offline: { type: "boolean" },
    "level-tiles": { type: "boolean" },
    "terrain-extremes": { type: "boolean" },
    viewers: { type: "string" },
    mode: { type: "string", default: "route" },
    out: { type: "string" },
    repeat: { type: "string", default: "1" },
    net: { type: "string", default: "warm" },
    link: { type: "string", default: "per-response" },
    "dataset-cache": { type: "string" },
    "dataset-cache-mode": { type: "string", default: "replay" },
    "native-dist": {
      type: "string",
      default: join(EVIDENCE, "builds/native-current"),
    },
    "native-url": { type: "string" },
    "native-query": { type: "string", default: "" },
    capture: { type: "string", default: "1" },
    "gpu-channel": { type: "string", default: "warm" },
    label: { type: "string", default: "" },
    width: { type: "string", default: "1280" },
    height: { type: "string", default: "720" },
    dpr: { type: "string", default: "1" },
  },
});
const gpuChannel = params["gpu-channel"];
if (gpuChannel !== "warm" && gpuChannel !== "cold")
  throw new Error("Use --gpu-channel warm or cold");
const recordedPath = join(EVIDENCE, "tracks", params.scene + ".json");
if (
  params["terrain-extremes"] &&
  (params.scene !== "terrain" || !["route", "refs"].includes(params.mode))
)
  throw new Error(
    "--terrain-extremes requires --scene terrain and --mode route or refs",
  );
if (
  params["terrain-parity"] &&
  (params.scene !== "terrain" || params.mode !== "route")
)
  throw new Error("--terrain-parity requires --scene terrain --mode route");
if (
  params["city-street"] &&
  (params.scene !== "city" || !["route", "refs"].includes(params.mode))
)
  throw new Error(
    "--city-street requires --scene city and --mode route or refs",
  );
function selectTrack() {
  if (params["city-street"]) return cityStreet();
  if (params["terrain-extremes"])
    return terrainExtremes(params["terrain-parity"] ? 65_000 : undefined);
  if (["startup", "point-history"].includes(params.mode)) return null;
  if (params.scene !== "city") return makeTrack(params.scene);
  if (params.mode === "record") return null;
  return makeRecordedTrack(JSON.parse(readFileSync(recordedPath, "utf8")));
}
const track = selectTrack();
const out = resolve(params.out);
mkdirSync(out, { recursive: true });
const capture = params.capture === "1";
const NETWORK = {
  warm: { latency: 20, mbps: 0 },
  cold: { latency: 100, mbps: 40 },
  "orbit-delivery": { latency: 100, mbps: 40 },
}[params.net];
if (!NETWORK) throw new Error("--net accepts warm, cold or orbit-delivery");
if (params.link !== "per-response" && params.link !== "shared")
  throw new Error("--link accepts per-response or shared");
// Shared mode splits link capacity. Individual limits scale with concurrency.
const link =
  params.link === "shared" && NETWORK.mbps > 0
    ? createSharedLink(NETWORK.mbps)
    : null;
const network = {
  latencyMs: NETWORK.latency,
  mbps: NETWORK.mbps,
  link: NETWORK.mbps > 0 ? params.link : "unshaped",
  proxy: params.offline ? "offline" : "read-through",
  datasetOrigins: params["dataset-cache"]
    ? `${params["dataset-cache-mode"]} ${resolve(params["dataset-cache"])}`
    : "live",
};

const tls = {
  key: readFileSync(process.env.TILED_VTKJS_BENCH_TLS_KEY),
  cert: readFileSync(process.env.TILED_VTKJS_BENCH_TLS_CERT),
};
let orbitDelivery = null;
let releaseOrbit = null;
const endOrbitDelay = () => {
  releaseOrbit?.();
  releaseOrbit = orbitDelivery = null;
};
if (params["level-tiles"] && !params["terrain-parity"])
  throw new Error("--level-tiles requires --terrain-parity");
const levelTiles = params["level-tiles"]
  ? await Promise.all(
      Array.from({ length: 17 }, (_, z) => {
        const value = 32 + z * 13;
        return sharp({
          create: {
            width: 256,
            height: 256,
            channels: 3,
            background: { r: value, g: value, b: value },
          },
        })
          .png({ palette: true })
          .toBuffer();
      }),
    )
  : undefined;
const bench = createBenchServer({
  levelTiles,
  offline: params.offline,
  cacheDir: join(EVIDENCE, "cache"),
  roots: [],
  latencyMs: NETWORK.latency,
  link,
  async beforeDelivery(record) {
    if (orbitDelivery && record.path.startsWith("/gaussian-city/tiles/")) {
      record.heldDuringOrbit = true;
      await orbitDelivery;
      record.orbitRelease = performance.timeOrigin + performance.now();
    }
  },
});
bench.net.mbps = NETWORK.mbps;
const peerModules = resolve(here, "../../node_modules");
const nativeServer = await listen(
  bench.handler([["/", resolve(params["native-dist"])]]),
  0,
  tls,
);
const peerServer = await listen(
  bench.handler([
    ["/cesium/", join(peerModules, "cesium/Build/Cesium")],
    ["/maplibre/", join(peerModules, "maplibre-gl/dist")],
    ["/", join(EVIDENCE, "builds/peers")],
  ]),
  0,
  tls,
);
const nativeOrigin = params["native-url"]
  ? new URL(params["native-url"]).origin
  : `https://127.0.0.1:${nativeServer.address().port}`;
const peerOrigin = `https://127.0.0.1:${peerServer.address().port}`;
const serverLog = (clear = true) => bench.requests(clear);
if (!["replay", "record"].includes(params["dataset-cache-mode"]))
  throw new Error("--dataset-cache-mode accepts replay or record");
const datasetCache = params["dataset-cache"]
  ? createHttpCache({
      mode: params["dataset-cache-mode"],
      directory: resolve(params["dataset-cache"]),
      origins: [
        "https://data.3dbag.nl/",
        "https://open-lidar-data.s3.eu-central-1.amazonaws.com/",
      ],
      shape: {
        latencyMs: NETWORK.latency,
        ...(link
          ? { transfer: link.transfer }
          : { bytesPerSecond: (NETWORK.mbps * 1e6) / 8 }),
      },
    })
  : null;

const trackSource = readFileSync(join(here, "track.mjs"), "utf8").replace(
  /^export /gm,
  "",
);
const COPC = "https://s3.amazonaws.com/hobu-lidar/autzen-classified.copc.laz";
const nativeQuery = {
  amsterdam: { native: "?basemap=amsterdam" },
  terrain: { native: `?terrainOnly&url=${encodeURIComponent(COPC)}` },
  city: {
    native: "?basemap=jastrzebia-gora",
    "native-nobasemap": "?basemap=jastrzebia-gora",
  },
  splats: {
    native: "?basemap=jastrzebia-gora",
    "native-nobasemap": "?basemap=jastrzebia-gora",
  },
}[params.scene];

// In-page adapter for the probe-enabled explorer build (build-native.mjs).
const installNative = (options) => {
  const P = globalThis.__probe;
  const m = P.map;
  const b = m.bench;
  const T = globalThis.__track;
  const epoch = () => performance.timeOrigin + performance.now();
  const paints = [];
  const frames = [];
  const paintPoseTimes = [];
  // Use navigation as time zero on the page.
  const milestones = {
    firstAllLayerPaint: null,
    pointsCovered: null,
  };
  const mapVisible = () => {
    const toggle = document.querySelector("#show-basemap");
    return !!toggle && toggle.checked && !toggle.disabled;
  };
  const trackMilestones = (lookup) => {
    if (milestones.firstAllLayerPaint === null) {
      const visible = P.datasets().filter((dataSet) => dataSet.visible);
      const drawn = visible.every((dataSet) => {
        const { renderer } = dataSet.stats();
        return (
          (dataSet.kind === "points"
            ? renderer.drawnPoints
            : renderer.drawnTiles) > 0
        );
      });
      if (
        visible.length &&
        drawn &&
        (!mapVisible() || m.diagnostics().drawnPatches > 0)
      )
        milestones.firstAllLayerPaint = lookup;
    }
    const admittedPoints = globalThis.__pointAdmission?.();
    if (
      admittedPoints &&
      milestones.firstAllLayerPaint !== null &&
      milestones.pointsCovered === null &&
      admittedPoints.uncovered === 0
    )
      milestones.pointsCovered = lookup;
  };
  let appliedPoseTime = null;
  let onPointPaint = null;
  const inner = m.host.render;
  m.host.render = (tick) => {
    const t = epoch();
    const report = inner(tick);
    if (!report) return report;
    paints.push(t);
    paintPoseTimes.push([t, epoch(), appliedPoseTime]);
    if (
      milestones.firstAllLayerPaint === null ||
      milestones.pointsCovered === null
    )
      trackMilestones(t - performance.timeOrigin);
    frames.push([
      t,
      epoch(),
      report.cpuPrepareMs,
      report.cpuSubmitMs,
      report.queueWaitMs,
      report.uploadJobs,
      report.uploadsPending ? 1 : 0,
    ]);
    if (
      onPointPaint &&
      report.uploadJobs === 0 &&
      !m.host.resources.uploads.pending &&
      !m.host.diagnostics().workPending
    ) {
      const points = window.bench.points();
      if (
        points.count > 0 &&
        points.members.every(({ loadPending }) => loadPending === 0)
      ) {
        const settled = onPointPaint;
        onPointPaint = null;
        settled(points);
      }
    }
    return report;
  };
  const toScene = (ecef) => {
    const g = T.ecefToGeodetic(ecef);
    return b.geodeticToScene(b.frame, b.geodeticFromDegrees(g.lon, g.lat, g.h));
  };
  const telemetry = [];
  setInterval(() => {
    try {
      const d = m.host.diagnostics();
      const ds = P.datasets()[0];
      const st = ds?.stats?.();
      telemetry.push([
        epoch(),
        d.motion.moving ? "moving" : "idle",
        d.workPending ? 1 : 0,
        m.diagnostics().drawnPatches,
        st?.effectiveScreenSpaceErrorPx ?? null,
        st?.renderer?.drawnTiles ?? null,
        P.gaussian?.stats?.(P.renderer)?.displayedSplats ?? null,
      ]);
    } catch (e) {
      telemetry.push([epoch(), "err", String(e)]);
    }
  }, 100);
  window.bench = {
    name: "native",
    ready: true,
    paints,
    frames,
    telemetry,
    paintPoseTimes,
    errors: [],
    sceneCamera: () => b.navigation.camera(),
    settlePointView(camera) {
      return new Promise((resolve) => {
        onPointPaint = resolve;
        b.navigation.setCamera(camera);
        m.scheduleRender();
      });
    },
    points() {
      const members = P.datasets()
        .filter(({ kind }) => kind === "points")
        .map((member) => member.stats());
      return {
        camera: window.bench.sceneCamera(),
        replacement: {
          pending: m.host.diagnostics().workPending,
          surface:
            b
              .basemap()
              .layer.presentedFrame()
              ?.entries.map(({ patch: surfacePatch }) => {
                const { z: tileZ, x: tileX, y: tileY } = surfacePatch.tile;
                return tileZ + "/" + tileX + "/" + tileY;
              }) ?? [],
          tiles: P.datasets()
            .filter(({ kind }) => kind === "tiles")
            .map((member) => {
              const { pending, renderer } = member.stats();
              return { id: member.id, pending, nodeIds: renderer.drawnTileIds };
            }),
        },
        cache: globalThis.__pointCacheBytes?.(),
        admission: globalThis.__pointAdmission?.(),
        count: members.reduce(
          (total, member) => total + (member.renderer.drawnPoints ?? 0),
          0,
        ),
        members: members.map(
          ({ pointBudget, memoryLimited, loadPending, renderer }) => ({
            pointBudget,
            memoryLimited,
            count: renderer.drawnPoints,
            loadPending,
            nodeIds: renderer.drawnTileIds,
          }),
        ),
      };
    },
    setPose(p, poseTime = null) {
      const c = T.poseToEcef(p, 0);
      const viewer = document.querySelector("#viewer");
      if (viewer.dataset.scenePending === "false")
        viewer.dataset.scenePending = "true";
      const eye = toScene(c.eye),
        target = toScene(c.target);
      const upTip = toScene(c.eye.map((v, i) => v + c.up[i] * 10));
      const up = upTip.map((v, i) => v - eye[i]);
      const cur = b.navigation.camera();
      b.navigation.setCamera(
        b.lookAt(eye, target, up, {
          viewportCssPx: cur.viewportCssPx,
          verticalFov: options.fovy,
          devicePixelRatio: cur.devicePixelRatio,
        }),
      );
      appliedPoseTime = poseTime;
    },
    cameraEcef() {
      const cam = b.navigation.camera();
      const toEcef = (s) => {
        const g = b.sceneToGeodetic(b.frame, s);
        return T.geodeticToEcef(
          (g.longitude * 180) / Math.PI,
          (g.latitude * 180) / Math.PI,
          g.height,
        );
      };
      const eye = toEcef(cam.eye);
      const ahead = toEcef(cam.eye.map((v, i) => v + cam.forward[i] * 100));
      const top = toEcef(cam.eye.map((v, i) => v + cam.up[i] * 100));
      return {
        eye,
        forward: ahead.map((v, i) => (v - eye[i]) / 100),
        up: top.map((v, i) => (v - eye[i]) / 100),
      };
    },
    gpuInfo() {
      const i = m.host.device()?.adapterInfo;
      return i
        ? {
            api: "WebGPU",
            vendor: i.vendor,
            architecture: i.architecture,
            device: i.device,
            description: i.description,
            isFallbackAdapter: i.isFallbackAdapter,
          }
        : null;
    },
    interaction(on) {
      if (on) m.host.beginInteraction();
      else m.host.endInteraction();
      m.scheduleRender();
    },
    enableInput(on) {
      b.navigation.setEnabled(on);
    },
    milestones: () => ({ ...milestones }),
    settings() {
      return {
        renderer: "tiled-vtkjs WebGPU explorer",
        url: location.href,
        query: [...new URLSearchParams(location.search)],
        viewportCssPx: [innerWidth, innerHeight],
        pixelRatio: devicePixelRatio,
        basemap: mapVisible(),
        terrain: document.querySelector("#show-terrain")?.checked ?? null,
        cacheLimitBytes: m.host.resources.cache.maxBytes,
        budgets: m.host.budgets()?.budgets ?? null,
        datasets: P.datasets().map((dataSet) => {
          const s = dataSet.stats();
          return {
            id: dataSet.id,
            kind: dataSet.kind,
            label: dataSet.label,
            visible: dataSet.visible,
            maximumScreenSpaceErrorPx: s.maximumScreenSpaceErrorPx ?? null,
            pointBudget: s.pointBudget ?? null,
          };
        }),
      };
    },
  };
};

// Common in-page instrumentation: rAF cadence, long tasks, camera driver.
const installCommon = () => {
  const epoch = () => performance.timeOrigin + performance.now();
  const raf = (globalThis.__raf = []);
  const tick = (ts) => {
    raf.push(performance.timeOrigin + ts);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const longtasks = (globalThis.__longtasks = []);
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        longtasks.push([performance.timeOrigin + e.startTime, e.duration]);
    }).observe({ type: "longtask", buffered: false });
  } catch {}
  globalThis.__drive = (trackJson, useInteraction) =>
    new Promise((resolve, reject) => {
      const tr = JSON.parse(trackJson);
      const log = [];
      const watchdog = setTimeout(
        () =>
          reject(
            new Error("The camera route stopped producing animation frames"),
          ),
        tr.duration + 45_000,
      );
      let t0 = null;
      let kind = "hold";
      let segment;
      const step = (ts) => {
        try {
          const now = performance.timeOrigin + ts;
          if (t0 === null) t0 = now;
          const t = now - t0;
          const at = globalThis.__track.poseAt(tr, Math.min(t, tr.duration));
          if (useInteraction && at.kind !== kind) {
            window.bench.interaction?.(at.kind === "gesture");
            kind = at.kind;
          }
          const changedSegment = at.segment !== segment;
          if (changedSegment) {
            segment = at.segment;
            void globalThis.__routeSegment?.(segment);
          }
          // Reapplying a stationary pose can keep interaction-based LOD active.
          if (changedSegment || at.kind === "gesture")
            window.bench.setPose(at.pose, now);
          log.push([now, t]);
          if (t >= tr.duration) {
            if (useInteraction && kind === "gesture")
              window.bench.interaction?.(false);
            clearTimeout(watchdog);
            resolve({ t0, log });
            return;
          }
          requestAnimationFrame(step);
        } catch (error) {
          clearTimeout(watchdog);
          reject(error);
        }
      };
      requestAnimationFrame(step);
    });
  let rec = null;
  globalThis.__camRecStart = () => {
    rec = [];
    const step = (ts) => {
      if (!rec) return;
      const c = window.bench.cameraEcef();
      rec.push([performance.timeOrigin + ts, ...c.eye, ...c.forward, ...c.up]);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  globalThis.__camRecStop = () => {
    const r = rec;
    rec = null;
    return r;
  };
  globalThis.__sampleCamera = (ms) =>
    new Promise((resolve) => {
      const samples = [];
      const end = epoch() + ms;
      const step = (ts) => {
        try {
          const c = window.bench.cameraEcef();
          samples.push([
            performance.timeOrigin + ts,
            ...c.eye,
            ...(c.forward ?? c.target),
          ]);
        } catch (e) {
          samples.error ??= String(e?.stack ?? e);
        }
        if (epoch() < end) requestAnimationFrame(step);
        else
          resolve(samples.error ? { error: samples.error, samples } : samples);
      };
      requestAnimationFrame(step);
    });
  const events = (globalThis.__inputEvents = []);
  for (const type of ["wheel", "pointerdown", "pointermove", "pointerup"])
    addEventListener(
      type,
      (e) =>
        events.push([
          type,
          performance.timeOrigin + e.timeStamp,
          e.clientX,
          e.clientY,
        ]),
      { capture: true, passive: true },
    );
};

const viewerUrl = (viewer, layout) => {
  if (viewer.startsWith("native"))
    return (
      (params["native-url"] ?? nativeOrigin + "/") +
      nativeQuery[viewer] +
      (params["terrain-parity"] ? "&terrainParity=" + track.geoidN : "") +
      (params["native-query"] ? "&" + params["native-query"] : "")
    );
  const [name, backend] = viewer.split("-");
  const q = new URLSearchParams({
    viewer: name,
    scene: params.scene,
    x: layout.x,
    y: layout.y,
    w: layout.width,
    h: layout.height,
    fovy: FOVY,
  });
  if (backend) q.set("backend", backend);
  else if (name === "three")
    q.set("backend", params.scene === "terrain" ? "webgl" : "webgpu");
  return `${peerOrigin}/?${q}`;
};

const W = Number(params.width),
  H = Number(params.height);
const FOVY = params.scene === "city" ? Math.PI / 4 : 2 * Math.atan(1 / 3);

async function openViewer(gpu, viewer, layout, traceStartup = false) {
  const context = await gpu.browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: Number(params.dpr),
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const consoleLog = [];
  page.on("console", (m) => {
    if (consoleLog.length < 300)
      consoleLog.push(m.type() + ": " + m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => consoleLog.push("pageerror: " + e.message));
  if (viewer.startsWith("native")) await datasetCache?.install(page);
  await page.addInitScript(
    `globalThis.__track = (() => { ${trackSource}; return { SCENES, makeTrack, interpolate, poseAt, geodeticToEcef, ecefToGeodetic, enuBasis, poseToEcef }; })();`,
  );
  const url = viewerUrl(viewer, layout);
  let gpuWarmup;
  if (traceStartup && gpuChannel === "warm") {
    const blank = new URL("/__gpu_channel_ready__", url).href;
    await page.route(blank, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto(blank, { waitUntil: "domcontentloaded" });
    gpuWarmup = await page.evaluate(async () => {
      const start = performance.now();
      const request = navigator.gpu.requestAdapter();
      const synchronousMs = performance.now() - start;
      if (!(await request))
        throw new Error("GPU channel warmup found no WebGPU adapter");
      return { synchronousMs, elapsedMs: performance.now() - start };
    });
    await page.unroute(blank);
  }
  const stopTrace = traceStartup
    ? await startChromeTrace(context, page, true)
    : undefined;
  const loadStart = Date.now();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  if (viewer.startsWith("native")) {
    const statusResult = await page
      .waitForFunction(
        () => {
          if (globalThis.__probe?.map?.bench) return "ready";
          const detail = document.querySelector("#message")?.textContent;
          return detail && !detail.startsWith("Loading")
            ? "the explorer reported: " + detail
            : false;
        },
        null,
        { timeout: 60_000 },
      )
      .then((resource) => resource.jsonValue())
      .catch((cause) => String(cause?.message ?? cause));
    if (statusResult !== "ready")
      throw new Error(
        `No benchmark hook at ${url}. Expected ` +
          `globalThis.__probe.map.bench (${statusResult}). Run ` +
          `build-native.mjs in the target checkout.\n` +
          consoleLog.slice(-10).join("\n"),
      );
    if (viewer === "native-nobasemap")
      await page.evaluate(() => {
        const c = document.querySelector("#show-basemap");
        if (c.checked) c.click();
      });
    await page.evaluate(installNative, { fovy: FOVY });
  } else {
    await page.waitForFunction(() => window.bench, null, { timeout: 90_000 });
    const ok = await page.evaluate(() => window.bench.ready);
    if (!ok)
      throw new Error(
        viewer +
          " failed: " +
          JSON.stringify(await page.evaluate(() => window.bench.errors)),
      );
  }
  await page.evaluate(installCommon);
  const rect = await page.evaluate(() => {
    const r = document.querySelector("#viewer").getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  });
  return {
    context,
    page,
    cdp,
    url,
    consoleLog,
    rect,
    loadStart,
    stopTrace,
    gpuWarmup,
    observePixels: viewer.split("-")[0] === "three",
  };
}

// Match the reference encoder so compression alone cannot fail a hold.
const jpegQuality = 85;
const jpeg = async (cdp) =>
  Buffer.from(
    (
      await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: jpegQuality,
      })
    ).data,
    "base64",
  );

// The 250 ms screenshot interval and pixel threshold define this measurement.
async function settleShot(
  view,
  { minMs = 0, idleMs = 0, maxMs = 30_000 } = {},
) {
  const start = Date.now();
  let previous;
  let stableSince;
  let stable = 0;
  let shot;
  const grey = async (buf) =>
    new Uint8Array(
      await sharp(buf).greyscale().resize(320, 180).raw().toBuffer(),
    );
  while (Date.now() - start < maxMs) {
    await view.page.waitForTimeout(250);
    shot = await jpeg(view.cdp);
    const greyPixels = await grey(shot);
    const now = Date.now();
    const idle = view.observePixels
      ? greyPixels.some((value) => value > 0)
      : await view.page.evaluate(isPublishedIdle);
    let same = false;
    if (idle && previous?.pixels.length === greyPixels.length) {
      let difference = 0;
      for (let i = 0; i < greyPixels.length; i++)
        difference += Math.abs(greyPixels[i] - previous.pixels[i]);
      same = difference / greyPixels.length < 0.4;
    }
    if (same) {
      stableSince ??= now;
      stable += 1;
      if (stable >= 3 && now - stableSince >= idleMs && now - start >= minMs)
        return { shot, ms: now - start, settled: true };
    } else {
      stableSince = undefined;
      stable = 0;
    }
    previous = { pixels: greyPixels };
  }
  return { shot, ms: Date.now() - start, settled: false };
}

async function waitIdle(
  view,
  { minMs = 1500, idleMs = 1000, maxMs = 60_000 } = {},
) {
  if (!view.observePixels)
    return waitForPublishedIdle(view.page, { minMs, idleMs, maxMs });
  const result = await settleShot(view, { minMs, idleMs, maxMs });
  return result.settled ? result.ms : null;
}

async function startScreencast(cdp, frames) {
  let resolveFirst;
  const first = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  let failure;
  const pendingAcks = new Set();
  const receive = ({ data, metadata, sessionId }) => {
    frames.push({ ts: metadata.timestamp * 1000, data });
    const ack = cdp
      .send("Page.screencastFrameAck", { sessionId })
      .catch((error) => {
        failure ??= error;
      });
    pendingAcks.add(ack);
    void ack.then(() => {
      pendingAcks.delete(ack);
      resolveFirst();
    });
  };
  cdp.on("Page.screencastFrame", receive);
  const stop = async () => {
    try {
      await cdp.send("Page.stopScreencast");
    } finally {
      cdp.off("Page.screencastFrame", receive);
      await Promise.all(pendingAcks);
    }
    if (failure) throw failure;
  };

  let started = false;
  let timeout;
  try {
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: jpegQuality,
      maxWidth: W,
      maxHeight: H,
      everyNthFrame: 1,
    });
    started = true;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error("Screencast sent no frame")),
        30_000,
      );
    });
    await Promise.race([first, deadline]);
    if (failure) throw failure;
    return stop;
  } catch (error) {
    if (started) await stop().catch(() => {});
    else cdp.off("Page.screencastFrame", receive);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

const layoutPath = join(EVIDENCE, `layout-${params.scene}.json`);
async function layout() {
  if (["startup", "point-history"].includes(params.mode))
    return { x: 0, y: 0, width: W, height: H };
  if (existsSync(layoutPath))
    return JSON.parse(readFileSync(layoutPath, "utf8"));
  return withMachineLock(async () => {
    const gpu = await launchBenchmarkGpu(chromium);
    try {
      const v = await openViewer(gpu, Object.keys(nativeQuery)[0], {
        x: 0,
        y: 0,
        width: W,
        height: H,
      });
      writeFileSync(layoutPath, JSON.stringify(v.rect));
      await v.context.close();
      return v.rect;
    } finally {
      await gpu.close();
    }
  });
}

const viewers = params.viewers.split(",");
const L = await layout();
const results = [];
let failed = false;
for (const viewer of viewers)
  await withMachineLock(async () => {
    const dir = join(
      out,
      viewer +
        (["route", "visual", "startup", "point-history"].includes(params.mode)
          ? `-r${params.repeat}-${params.net}${link ? "-shared" : ""}${capture ? "" : "-nocap"}`
          : ""),
    );
    mkdirSync(dir, { recursive: true });
    const row = {
      viewer,
      terrainParity: !!params["terrain-parity"],
      offline: !!params.offline,
      levelTiles: !!levelTiles,
      scene: params.scene,
      mode: params.mode,
      repeat: Number(params.repeat),
      net: NETWORK,
      capture,
      label: params.label,
      started: new Date().toISOString(),
      layout: L,
    };
    let v, gpu;
    try {
      gpu = await launchBenchmarkGpu(chromium);
      await serverLog(true);
      v = await openViewer(gpu, viewer, L, params.mode === "startup");
      Object.assign(row, { url: v.url, rect: v.rect });
      row.gpu = await v.page.evaluate(() => window.bench.gpuInfo());
      row.adapter = { webgpu: row.gpu, renderer: gpu.renderer };
      row.settings = await v.page.evaluate(() =>
        typeof window.bench.settings === "function"
          ? window.bench.settings()
          : window.bench.settings,
      );
      row.network = network;
      console.log(
        "SETTINGS",
        viewer,
        JSON.stringify({ network, ...row.settings }),
      );
      row.userAgent = await v.page.evaluate(() => navigator.userAgent);
      if (params.mode === "route") {
        if (params.net === "orbit-delivery") {
          await v.page.exposeFunction("__routeSegment", (segment) => {
            if (segment === "orbit") {
              orbitDelivery = new Promise((resolve) => {
                releaseOrbit = resolve;
              });
            } else if (segment === "orbit-hold") endOrbitDelay();
          });
        }
        await v.page.evaluate(
          (p) => window.bench.setPose(p),
          track.segments[0].from,
        );
        row.initialSettleMs = await waitIdle(v, {
          minMs: 2000,
          idleMs: 1500,
          maxMs: 90_000,
        });
        row.loadToSettledMs = Date.now() - v.loadStart;
        await bench.waitForRequests();
        const setupRequests = await serverLog(true);
        row.setupRequests = setupRequests;
        if (row.initialSettleMs === null)
          throw new Error("The route did not settle before playback");
        const frames = [];
        const stopScreencast = capture
          ? await startScreencast(v.cdp, frames)
          : undefined;
        let marks;
        try {
          row.clock = await v.page.evaluate(() => ({
            page: performance.timeOrigin + performance.now(),
            date: Date.now(),
          }));
          marks = await v.page.evaluate(
            (json) =>
              globalThis
                .__drive(json, true)
                .then((r) => ({ t0: r.t0, poses: r.log })),
            JSON.stringify(track),
          );
          if (capture) {
            // Keep the measured capture tail after the camera route ends.
            await v.page.waitForTimeout(200);
          }
        } finally {
          await stopScreencast?.();
        }
        Object.assign(row, marks);
        if (params.offline) await bench.waitForRequests();
        row.requests = await serverLog(true);
        if (
          params.offline &&
          [...setupRequests, ...row.requests].some(
            (r) =>
              !r.hit ||
              r.error ||
              (params["terrain-parity"] && r.sourceStatus !== 200),
          )
        )
          throw new Error("Incomplete offline cache");
        Object.assign(
          row,
          await v.page.evaluate(
            (t0) => ({
              raf: globalThis.__raf.filter((t) => t >= t0 - 2000),
              paints: window.bench.paints.filter((t) => t >= t0 - 2000),
              paintPoseTimes: window.bench.paintPoseTimes?.filter(
                ([t]) => t >= t0 - 2000,
              ),
              frames: window.bench.frames?.filter((f) => f[0] >= t0 - 2000),
              telemetry: window.bench.telemetry?.filter(
                (f) => f[0] >= t0 - 2000,
              ),
              longtasks: globalThis.__longtasks.filter(([t]) => t >= t0 - 2000),
              errors: window.bench.errors,
            }),
            row.t0,
          ),
        );
        mkdirSync(join(dir, "frames"), { recursive: true });
        row.screencast = frames.map((f, i) => {
          const file = `frames/${String(i).padStart(5, "0")}.jpg`;
          writeFileSync(join(dir, file), Buffer.from(f.data, "base64"));
          return { file, ts: f.ts };
        });
        row.track = track;
      } else if (params.mode === "point-history") {
        row.initialSettleMs = await waitIdle(v, {
          minMs: 1500,
          idleMs: 1000,
          maxMs: 90_000,
        });
        if (row.initialSettleMs === null)
          throw new Error("The point scene did not settle");
        const anchor = await v.page.evaluate(() => {
          window.bench.enableInput(true);
          return window.bench.sceneCamera();
        });
        const recorded = join(out, "point-orbit-poses.json");
        let orbit;
        if (existsSync(recorded)) {
          orbit = JSON.parse(readFileSync(recorded, "utf8"));
        } else {
          orbit = [];
          const cx = 640;
          const cy = 360;
          await v.page.mouse.move(cx, cy);
          await v.page.mouse.down({ button: "right" });
          try {
            for (let i = 0; i < 10; i++) {
              const angle = (0.025 + i * 0.091) * Math.PI * 2;
              await v.page.mouse.move(
                cx + 140 * Math.sin(angle),
                cy + 20 * Math.sin(angle * 0.5),
                { steps: 1 },
              );
              orbit.push(
                await v.page.evaluate(() => window.bench.sceneCamera()),
              );
            }
          } finally {
            await v.page.mouse.up({ button: "right" });
          }
          row.orbit = orbit;
          if (new Set(orbit.map((pose) => JSON.stringify(pose))).size !== 10)
            throw new Error(
              "The point orbit did not produce ten distinct poses",
            );
          writeFileSync(recorded, JSON.stringify(orbit));
        }
        row.pointHistory = [];
        for (const [history, order] of [
          ["forward", [...orbit.keys()]],
          ["reverse", [...orbit.keys()].reverse()],
        ]) {
          await v.page.evaluate(
            (camera) => window.bench.settlePointView(camera),
            anchor,
          );
          for (const index of order) {
            const start = Date.now();
            const settled = await v.page.evaluate(
              (camera) => window.bench.settlePointView(camera),
              orbit[index],
            );
            row.pointHistory.push({
              history,
              index,
              settledMs: Date.now() - start,
              ...settled,
            });
          }
        }
        const forward = row.pointHistory.filter(
          ({ history }) => history === "forward",
        );
        const reverse = row.pointHistory.filter(
          ({ history }) => history === "reverse",
        );
        const cut = ({ members }) =>
          members.map(({ count, nodeIds }) => [count, [...nodeIds].sort()]);
        const mismatches = forward
          .filter(
            (pose) =>
              JSON.stringify(cut(pose)) !==
              JSON.stringify(
                cut(reverse.find(({ index }) => index === pose.index)),
              ),
          )
          .map(({ index }) => index);
        const overBudget = row.pointHistory
          .filter(
            ({ members }) =>
              members.reduce((total, { count }) => total + count, 0) >
              members[0].pointBudget,
          )
          .map(({ history, index }) => [history, index]);
        row.pointCutCheck = { mismatches, overBudget };
        if (mismatches.length || overBudget.length)
          throw new Error(
            "Point history cut failed: " + JSON.stringify(row.pointCutCheck),
          );
      } else if (params.mode === "startup") {
        row.gpuChannel = gpuChannel;
        row.gpuWarmup = v.gpuWarmup;
        row.initialSettleMs = await waitIdle(v, {
          minMs: 1500,
          idleMs: 1000,
          maxMs: 90_000,
        });
        row.loadToSettledMs = Date.now() - v.loadStart;
        row.trace = await v.stopTrace(join(dir, "startup.trace.json.gz"));
        row.milestones = await v.page.evaluate(
          () => window.bench.milestones?.() ?? null,
        );
        console.log("MILESTONES", viewer, JSON.stringify(row.milestones));
      } else if (params.mode === "visual") {
        const zoom = track.segments.find(({ name }) => name === "zoom");
        const heightAt = ({ eye }) => ecefToGeodetic(eye).h;
        const poses = track.segments.flatMap(
          (segment) => segment.samples ?? [segment.from, segment.to],
        );
        const closest = poses.reduce((best, pose) =>
          heightAt(pose) < heightAt(best) ? pose : best,
        );
        const fixed = [
          ["far", track.segments[0].from],
          ["mid", poseAt(track, zoom.t0 + zoom.dur * 0.5).pose],
          ["close", poseAt(track, zoom.t0 + zoom.dur * 0.9).pose],
          ["closest", closest],
        ];
        row.fixed = [];
        for (const [name, pose] of fixed) {
          await v.page.evaluate((p) => window.bench.setPose(p), pose);
          const settledMs = await waitIdle(v, {
            minMs: 500,
            idleMs: 1000,
            maxMs: 90_000,
          });
          if (settledMs === null)
            throw new Error("The view did not settle at " + name);
          const gpuMs = await v.page.evaluate(() =>
            globalThis.__probe.sampleGpu(),
          );
          const filename = name + ".png";
          await v.page.screenshot({
            path: join(dir, filename),
            scale: "device",
            clip: v.rect,
          });
          row.fixed.push({
            name,
            pose,
            height: heightAt(pose),
            filename,
            settledMs,
            gpuMs,
          });
        }
      } else if (params.mode === "debug") {
        // Prints window.bench.debug() at the first reference pose; for bringing up a viewer.
        await v.page.evaluate(
          (p) => window.bench.setPose(p),
          track.refs[1].pose,
        );
        // Debug mode records a fixed-age sample from the diagnostic pose.
        await v.page.waitForTimeout(6000);
        console.log(
          viewer,
          JSON.stringify(
            await v.page.evaluate(() => window.bench.debug?.() ?? null),
            null,
            1,
          ),
        );
        console.log(viewer, v.consoleLog.slice(-20).join("\n"));
        writeFileSync(join(dir, "debug.jpg"), await jpeg(v.cdp));
      } else if (params.mode === "refs") {
        row.refs = [];
        await v.page.evaluate(
          (p) => window.bench.setPose(p),
          track.segments[0].from,
        );
        row.initialSettleMs = await waitIdle(v, {
          minMs: 2000,
          idleMs: 1500,
          maxMs: 90_000,
        });
        for (const ref of track.refs) {
          await v.page.evaluate((p) => window.bench.setPose(p), ref.pose);
          const s = await settleShot(v, { maxMs: 40_000 });
          writeFileSync(join(dir, ref.name + ".jpg"), s.shot);
          row.refs.push({
            name: ref.name,
            t: ref.t,
            settled: s.settled,
            ms: s.ms,
            file: ref.name + ".jpg",
          });
          console.log(viewer, ref.name, s.settled, s.ms);
        }
        row.requests = (await serverLog(true)).length;
        row.track = track;
      } else if (params.mode === "record") {
        // The route/route.mjs gestures, on the explorer's own fitted view.
        const ZOOM_AT = JSON.parse(process.env.ZOOM_AT ?? "[455,365]");
        row.initialSettleMs = await waitIdle(v, {
          minMs: 3000,
          idleMs: 2000,
          maxMs: 120_000,
        });
        const now = () =>
          v.page.evaluate(() => performance.timeOrigin + performance.now());
        const marks = [];
        const mark = async (label) => marks.push({ label, t: await now() });
        await v.page.evaluate(() => globalThis.__camRecStart());
        await v.page.mouse.move(ZOOM_AT[0], ZOOM_AT[1]);
        await v.page.waitForTimeout(300);
        await mark("zoom-start");
        for (let i = 0; i < 75; i++) {
          await v.page.mouse.wheel(0, Number(process.env.ZOOM_DELTA ?? -40));
          await v.page.waitForTimeout(25);
        }
        await mark("zoom-end");
        await v.page.waitForTimeout(6000);
        row.zoomSettleMs = await waitIdle(v, {
          minMs: 0,
          idleMs: 3000,
          maxMs: 60_000,
        });
        row.closeCamZ = await v.page.evaluate(
          () => globalThis.__probe.map.bench.navigation.camera().eye[2],
        );
        await mark("orbit-start");
        await v.page.mouse.down({ button: "right" });
        for (let i = 1; i <= 30; i++) {
          await v.page.mouse.move(ZOOM_AT[0] + (120 * i) / 30, ZOOM_AT[1], {
            steps: 1,
          });
          await v.page.waitForTimeout(33);
        }
        await v.page.mouse.up({ button: "right" });
        await mark("orbit-end");
        await v.page.waitForTimeout(3000);
        const samples = await v.page.evaluate(() => globalThis.__camRecStop());
        const t0 = marks[0].t - 2000;
        const rec = {
          source: v.url,
          zoomAt: ZOOM_AT,
          fovy: FOVY,
          viewport: [W, H],
          rect: v.rect,
          marks: marks.map((m) => ({ label: m.label, t: m.t - t0 })),
          samples: samples
            .filter((r) => r[0] >= t0)
            .map((r) => [r[0] - t0, ...r.slice(1)]),
        };
        mkdirSync(dirname(recordedPath), { recursive: true });
        writeFileSync(recordedPath, JSON.stringify(rec));
        row.recorded = recordedPath;
        // Eye height above the ellipsoid at the close pose, for comparison with route.mjs finalCamZ.
        const closeTrack = makeRecordedTrack(rec);
        row.closePose = closeTrack.refs[1].pose;
        row.trackSegments = closeTrack.segments.map(({ name, dur }) => ({
          name,
          dur,
        }));
      } else if (params.mode === "input") {
        const start = track.input.start;
        await v.page.evaluate((p) => window.bench.setPose(p), start);
        row.initialSettleMs = await waitIdle(v, {
          minMs: 2000,
          idleMs: 1500,
          maxMs: 60_000,
        });
        await v.page.evaluate(() => window.bench.enableInput(true));
        const cx = v.rect.x + v.rect.width / 2,
          cy = v.rect.y + v.rect.height / 2;
        await v.page.mouse.move(cx, cy);
        const phases = [];
        const sample = (ms) =>
          v.page.evaluate((ms) => globalThis.__sampleCamera(ms), ms);
        // One wheel notch in, then one out.
        for (const [name, dy] of [
          ["wheel-in", -100],
          ["wheel-out", 100],
        ]) {
          const p = sample(2000);
          await v.page.waitForTimeout(150);
          await v.page.mouse.wheel(0, dy);
          phases.push({ name, samples: await p });
          await v.page.waitForTimeout(300);
        }
        // A left-button flick: 300 px in about 100 ms, released while moving.
        {
          await v.page.mouse.move(cx - 150, cy);
          const p = sample(3500);
          await v.page.waitForTimeout(150);
          await v.page.mouse.down();
          for (let i = 1; i <= 6; i++) {
            await v.page.mouse.move(cx - 150 + 50 * i, cy);
            await v.page.waitForTimeout(16);
          }
          await v.page.mouse.up();
          phases.push({ name: "flick", samples: await p });
        }
        row.phases = phases;
        row.events = await v.page.evaluate(() =>
          globalThis.__inputEvents.filter(
            (e) => e[0] !== "pointermove" || true,
          ),
        );
      }
      row.settingsAtEnd = await v.page.evaluate(() =>
        typeof window.bench.settings === "function"
          ? window.bench.settings()
          : window.bench.settings,
      );
      console.log(
        "SETTINGS",
        viewer,
        "at end",
        JSON.stringify(row.settingsAtEnd),
      );
      row.sceneError = await v.page.evaluate(
        () => globalThis.__probe?.error?.() ?? null,
      );
      row.datasetCache = datasetCache?.stats() ?? null;
      row.link = link?.stats() ?? null;
      if (row.datasetCache?.unrecorded.length)
        throw new Error(
          `Dataset cache misses: ${row.datasetCache.unrecorded.length}. ` +
            `First missing request: ` +
            row.datasetCache.unrecorded[0],
        );
      row.splatMeasurement = await v.page.evaluate(() =>
        globalThis.__probe?.splatMeasurement?.(),
      );
      // The native device may still be starting when the page hook appears.
      row.gpu ??= await v.page.evaluate(() => window.bench.gpuInfo());
      row.adapter.webgpu = row.gpu;
      row.adapter.webglRenderer = await v.page.evaluate(() => {
        const gl = document.createElement("canvas").getContext("webgl2");
        const info = gl?.getExtension("WEBGL_debug_renderer_info");
        return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
      });
      if (
        !row.adapter.webglRenderer ||
        /swiftshader|llvmpipe|software/i.test(row.adapter.webglRenderer) ||
        row.gpu?.isFallbackAdapter
      )
        throw new Error(
          "Hardware rendering unavailable: " + JSON.stringify(row.adapter),
        );
      row.console = v.consoleLog;
      if (params.mode === "route") {
        const failure =
          row.sceneError ||
          row.errors?.[0] ||
          row.splatMeasurement?.errors?.[0] ||
          row.console.find((line) => line.startsWith("pageerror:"));
        if (failure) throw new Error("Route failed: " + String(failure));
      }
    } catch (error) {
      failed = true;
      row.error = String(error?.stack ?? error);
      console.log("ERROR", viewer, row.error);
      if (v) row.console = v.consoleLog;
    } finally {
      endOrbitDelay();
      writeFileSync(join(dir, "run.json"), JSON.stringify(row));
      if (v) await v.context.close().catch(() => {});
      await gpu?.close();
    }
    console.log(
      "done",
      viewer,
      params.mode,
      dir,
      row.error ? "ERROR" : "",
      row.gpu ? JSON.stringify(row.gpu) : "",
    );
    results.push(dir);
  });
nativeServer.close();
peerServer.close();
process.exitCode = failed ? 1 : 0;

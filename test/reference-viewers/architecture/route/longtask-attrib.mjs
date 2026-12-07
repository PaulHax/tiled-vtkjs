// Attributes long tasks (longtasks.mjs) to source via the CPU profile and the build's source maps.
// usage: node longtask-attrib.mjs <run.json> <distDir> [top=10]
// Writes <run>.attrib.json: per long task its phase, category milliseconds, top self-time
// and inclusive functions; plus category totals over all long tasks and count by threshold.
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { SourceMapConsumer } from "source-map-js";

const [runPath, distDir, topArg = "10"] = process.argv.slice(2);
const run = JSON.parse(readFileSync(runPath, "utf8"));
const profile = JSON.parse(
  readFileSync(runPath.replace(/\.json$/, ".cpuprofile"), "utf8"),
);
const consumers = new Map();
const consumerFor = (url) => {
  if (consumers.has(url)) return consumers.get(url);
  let c = null;
  try {
    const path = distDir + new URL(url).pathname + ".map";
    if (existsSync(path))
      c = new SourceMapConsumer(JSON.parse(readFileSync(path, "utf8")));
  } catch {}
  consumers.set(url, c);
  return c;
};
const parent = new Map();
for (const n of profile.nodes)
  for (const c of n.children ?? []) parent.set(c, n.id);
const info = new Map();
for (const n of profile.nodes) {
  const { url, lineNumber, columnNumber, functionName } = n.callFrame;
  let source = "",
    line = null,
    name = functionName;
  if (url) {
    const c = consumerFor(url);
    if (c) {
      const pos = c.originalPositionFor({
        line: lineNumber + 1,
        column: columnNumber,
      });
      source = (pos.source ?? url)
        .replace(/\\/g, "/")
        .replace(/^.*?\/esm\//, "vtk.js/")
        .replace(/^(?:\.\.\/)+/, "");
      line = pos.line;
      name = functionName || pos.name || "(anonymous)";
    } else source = url;
  }
  info.set(n.id, { source, line, name: name || "(anonymous)" });
}
const label = (o) =>
  `${o.name} ${o.source ? `${o.source}:${o.line ?? "?"}` : "(native)"}`;

// Category of one sample: the deepest frame with a known source decides; native leaves
// (GC, WebGPU calls) are named by themselves or by their nearest scripted caller.
const categoryOf = (id) => {
  const leaf = info.get(id);
  if (leaf.name === "(garbage collector)") return "GC";
  if (leaf.name === "(program)") return "(program) native";
  if (leaf.name === "(idle)") return "idle";
  for (let at = id; at !== undefined; at = parent.get(at)) {
    const { source: s, name: f } = info.get(at);
    if (!s) continue;
    if (
      /vtk\.js\/Rendering\/WebGPU\/(Pipeline|ShaderModule|ShaderCache|ShaderDescription|BindGroup|Sampler|Texture|TextureView)\b/.test(
        s,
      )
    )
      return "vtk.js pipeline/bind group/texture creation";
    if (
      /vtk\.js\/Rendering\/WebGPU\/(BufferManager|Buffer|UniformBuffer|StorageBuffer)\b/.test(
        s,
      )
    )
      return "vtk.js buffer creation/upload";
    if (/vtk\.js\//.test(s)) return "vtk.js scene graph/render";
    if (/src\/tiles3d\/gaussianSort/.test(s)) return "Gaussian sort hand-off";
    if (
      /src\/tiles3d\/gaussian(Packing|Geometry|Covariance|Color|Staging)/.test(
        s,
      )
    )
      return "Gaussian packing/covariance/colour staging";
    if (
      /src\/tiles3d\/gaussian(Storage|PageStorage|Arena)/.test(s) ||
      /GaussianPageStorage|webgpuGaussianPages/.test(s)
    )
      return "Gaussian arena grow/compaction/storage copy";
    if (/src\/tiles3d\/gaussianPresentation/.test(s))
      return "Gaussian presentation/index remap";
    if (/src\/tiles3d\/gaussian/.test(s))
      return `Gaussian adapter other (${f})`;
    if (/src\/tiles3d\/(decode|contentQueue|gltf|spz|glb)/.test(s))
      return "decode result handling";
    if (
      /src\/tiles3d\/(traversal|member|selection|tilesetSource|subtree|coverage)/.test(
        s,
      ) ||
      /src\/core\/(streamedSceneCoordinator|viewGovernor|submissionScheduler|memoryResources|memoryPool|requestAdmission|coverage)/.test(
        s,
      )
    )
      return "traversal/member/coordinator";
    if (/src\/tiles3d\/meshAdapter/.test(s)) return "mesh adapter";
    if (
      /src\/core\/(surface|raster|terrain|webMercator|geoid)/.test(s) ||
      /src\/webgpu\/(surface|raster)/.test(s) ||
      /explorerBasemap/.test(s)
    )
      return "basemap terrain/raster";
    if (/src\/webgpu\//.test(s)) return "WebGPU host/layers";
    if (/node_modules\/|examples\//.test(s)) return "other script";
    return `other (${s.split("/").slice(-2).join("/")})`;
  }
  return `native ${leaf.name}`;
};

// Sample timestamps (profile clock, us) -> performance.now() (ms) via the align marker.
const times = [];
let t = profile.startTime;
for (let i = 0; i < profile.samples.length; i++) {
  t += profile.timeDeltas[i] ?? 0;
  times.push(t);
}
const stackHas = (id, name) => {
  for (let at = id; at !== undefined; at = parent.get(at))
    if (info.get(at).name === name) return true;
  return false;
};
const alignIdx = profile.samples.findIndex((id) =>
  stackHas(id, "__alignMarker"),
);
if (alignIdx < 0) throw new Error("align marker not found in profile");
const toPerf = (us) => (us - times[alignIdx]) / 1000 + run.alignAt;
const perf = times.map(toPerf);
const dt = times.map((x, i) => ((times[i + 1] ?? x) - x) / 1000);

const marks = Object.fromEntries(run.marks.map(([t, l]) => [l, t]));
const phaseOf = (s) =>
  s < marks["zoom-start"] - 50
    ? "initial streaming (before zoom)"
    : s < marks["zoom-end"]
      ? "during zoom"
      : s < marks["orbit-start"]
        ? "after zoom"
        : s < marks["orbit-end"]
          ? "during orbit"
          : "after orbit";
const tasks = run.longtasks.filter(
  ([s]) =>
    s >= (marks["load-profile-start"] ?? marks["zoom-start"] - 50) &&
    s <= marks["orbit-idle"],
);
const totals = {};
const out = [];
for (const [start, dur] of tasks) {
  const self = new Map(),
    incl = new Map(),
    cats = new Map();
  let covered = 0;
  for (let i = 0; i < perf.length; i++) {
    if (perf[i] < start || perf[i] >= start + dur) continue;
    const id = profile.samples[i],
      ms = dt[i];
    covered += ms;
    const l = label(info.get(id));
    self.set(l, (self.get(l) ?? 0) + ms);
    const c = categoryOf(id);
    cats.set(c, (cats.get(c) ?? 0) + ms);
    const seen = new Set();
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const o = info.get(at);
      if (!o.source) continue;
      const k = label(o);
      if (seen.has(k)) continue;
      seen.add(k);
      incl.set(k, (incl.get(k) ?? 0) + ms);
    }
  }
  // Scale category time so per-task categories add up to the task duration.
  const scale = covered > 0 ? dur / covered : 0;
  const catMs = Object.fromEntries(
    [...cats]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => [k, Math.round(v * scale)]),
  );
  for (const [k, v] of Object.entries(catMs)) totals[k] = (totals[k] ?? 0) + v;
  out.push({
    startMs: Math.round(start - marks["zoom-start"]),
    alignMs: Math.round(start - run.alignAt),
    durationMs: Math.round(dur),
    phase: phaseOf(start),
    sampledMs: Math.round(covered),
    categories: catMs,
    topSelf: [...self]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([k, v]) => [k, Math.round(v)]),
    topInclusive: [...incl]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([k, v]) => [k, Math.round(v)]),
  });
}
const summary = {
  run: runPath,
  tasks: out.length,
  totalMs: Math.round(tasks.reduce((s, x) => s + x[1], 0)),
  over50: tasks.filter((x) => x[1] > 50).length,
  over100: tasks.filter((x) => x[1] > 100).length,
  over200: tasks.filter((x) => x[1] > 200).length,
  byPhase: out.reduce(
    (m, x) => ({ ...m, [x.phase]: (m[x.phase] ?? 0) + x.durationMs }),
    {},
  ),
  categoryTotals: Object.fromEntries(
    Object.entries(totals).sort((a, b) => b[1] - a[1]),
  ),
  longest: [...out]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, Number(topArg)),
  all: out,
};
writeFileSync(
  runPath.replace(/\.json$/, ".attrib.json"),
  JSON.stringify(summary, null, 1),
);
console.log(
  JSON.stringify({ ...summary, all: undefined, longest: undefined }, null, 1),
);
for (const x of summary.longest) {
  console.log(
    `\n${x.durationMs} ms at +${x.startMs} ms (${x.phase}), sampled ${x.sampledMs} ms`,
  );
  console.log("  categories", JSON.stringify(x.categories));
  console.log(
    "  self",
    x.topSelf
      .slice(0, 6)
      .map(([k, v]) => `${v} ${k}`)
      .join(" | "),
  );
  console.log(
    "  incl",
    x.topInclusive
      .slice(0, 10)
      .map(([k, v]) => `${v} ${k}`)
      .join(" | "),
  );
}

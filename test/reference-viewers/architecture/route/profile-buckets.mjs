// Buckets a CPU profile's self time by original source, via the build's source maps.
// usage: node profile-buckets.mjs <file.cpuprofile> <distDir> [run.json]
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { SourceMapConsumer } from "source-map-js";

const [profilePath, distDir, runPath] = process.argv.slice(2);
const profile = JSON.parse(readFileSync(profilePath, "utf8"));
const consumers = new Map();
const consumerFor = (url) => {
  if (consumers.has(url)) return consumers.get(url);
  let consumer = null;
  try {
    const path = distDir + new URL(url).pathname + ".map";
    if (existsSync(path))
      consumer = new SourceMapConsumer(JSON.parse(readFileSync(path, "utf8")));
  } catch {}
  consumers.set(url, consumer);
  return consumer;
};

const WEBGPU_NATIVE = new Set([
  "writeBuffer",
  "writeTexture",
  "setBindGroup",
  "setPipeline",
  "setVertexBuffer",
  "setIndexBuffer",
  "draw",
  "drawIndexed",
  "drawIndirect",
  "drawIndexedIndirect",
  "submit",
  "finish",
  "beginRenderPass",
  "beginComputePass",
  "end",
  "dispatchWorkgroups",
  "createBindGroup",
  "createBuffer",
  "createTexture",
  "createView",
  "createRenderPipeline",
  "createComputePipeline",
  "createCommandEncoder",
  "mapAsync",
  "getMappedRange",
  "unmap",
  "copyBufferToBuffer",
  "copyTextureToBuffer",
  "onSubmittedWorkDone",
  "getCurrentTexture",
  "configure",
  "createSampler",
  "destroy",
  "setViewport",
  "setScissorRect",
  "setBlendConstant",
  "setStencilReference",
  "pushDebugGroup",
  "popDebugGroup",
  "label",
  "createShaderModule",
  "createBindGroupLayout",
  "createPipelineLayout",
  "getBindGroupLayout",
]);

const original = (node) => {
  const { url, lineNumber, columnNumber, functionName } = node.callFrame;
  if (!url) return { source: "", name: functionName };
  const consumer = consumerFor(url);
  if (!consumer) return { source: url, name: functionName };
  const pos = consumer.originalPositionFor({
    line: lineNumber + 1,
    column: columnNumber,
  });
  return {
    source: pos.source ?? url,
    name: functionName || pos.name || "(anonymous)",
    line: pos.line,
  };
};

const bucketOf = ({ source, name }) => {
  if (!source) {
    if (name === "(idle)") return "idle";
    if (name === "(garbage collector)") return "GC";
    if (name === "(program)") return "(program) native/unattributed";
    if (name === "(root)") return "(root)";
    if (WEBGPU_NATIVE.has(name)) return "WebGPU API calls (native)";
    return "other native/DOM";
  }
  const s = source.replace(/\\/g, "/");
  const vtk = s.match(
    /(?:vtk\.js|tiled-vtk-js\/[0-9a-f]+\/esm|dist\/esm)\/((?:Rendering|Common|Filters|IO|Interaction|Imaging|macros|vtk|Proxy|Widgets).*)$/,
  );
  if (vtk) {
    const p = vtk[1];
    if (
      /Rendering\/WebGPU\/(BindGroup|Pipeline|ShaderCache|ShaderModule|ShaderDescription|RenderEncoder|ComputePass|Sampler|Texture|TextureView|UniformBuffer|StorageBuffer|BufferManager|Buffer|Device|Types|HardwareSelector)\b/.test(
        p,
      )
    )
      return "vtk WebGPU bind groups/pipelines/buffers/uniforms";
    if (/Rendering\/WebGPU\/.*(Mapper|CellArray)/.test(p))
      return "vtk mappers (updateBuffers etc.)";
    if (/Rendering\/WebGPU\//.test(p))
      return "vtk WebGPU scene graph/passes/render window";
    if (/Rendering\/(Core|SceneGraph)\//.test(p))
      return "vtk scene graph (Core/SceneGraph)";
    if (
      /Common\/Core|macros|Common\/DataModel|Common\/Transform|vtkMath|gl-matrix/.test(
        p,
      )
    )
      return "vtk core/macros/math/data model";
    return "vtk other";
  }
  if (/gl-matrix/.test(s)) return "vtk core/macros/math/data model";
  if (/src\/tiles3d\/gaussianSort/.test(s))
    return "Gaussian sort (main thread)";
  if (/src\/tiles3d\/gaussian/.test(s)) return "Gaussian adapter/presentation";
  if (
    /src\/tiles3d\/(traversal|member|selection|tilesetSource|contentQueue|subtree|coverage)/.test(
      s,
    )
  )
    return "tiled-vtkjs 3D Tiles selection/traversal";
  if (/src\/tiles3d\//.test(s))
    return "tiled-vtkjs 3D Tiles other (adapter/mesh)";
  if (/src\/points\//.test(s)) return "tiled-vtkjs point cloud member/LOD";
  if (
    /src\/core\/(streamedSceneCoordinator|viewGovernor|adaptiveBudget|submissionScheduler|memoryPool|admission|qualityAllocation|streamedMember)/.test(
      s,
    )
  )
    return "coordinator/governor/scheduler/memory";
  if (/src\/core\/(surface|raster|terrain|webMercator|geoid)/.test(s))
    return "basemap terrain/raster selection";
  if (/src\/core\//.test(s)) return "tiled-vtkjs core other";
  if (/src\/webgpu\//.test(s)) return "tiled-vtkjs WebGPU host/layers";
  if (/examples\//.test(s)) return "example app";
  if (/node_modules\//.test(s)) return "other deps";
  return "other script";
};

const parents = new Map();
for (const n of profile.nodes)
  for (const c of n.children ?? []) parents.set(c, n.id);
const info = new Map(profile.nodes.map((n) => [n.id, original(n)]));
const self = new Map(),
  buckets = new Map(),
  inclusive = new Map(),
  byBucket = new Map();
const deltas = profile.timeDeltas;
let total = 0;
profile.samples.forEach((id, i) => {
  const ms = (deltas[i + 1] ?? 0) / 1000;
  total += ms;
  const o = info.get(id);
  const label = `${o.name} ${o.source ? o.source.replace(/^.*?\/esm\//, "vtk.js/").replace(/^(?:\.\.\/)+/, "") + ":" + (o.line ?? "?") : "(native)"}`;
  self.set(label, (self.get(label) ?? 0) + ms);
  const b = bucketOf(o);
  const inBucket = byBucket.get(b) ?? new Map();
  inBucket.set(label, (inBucket.get(label) ?? 0) + ms);
  byBucket.set(b, inBucket);
  buckets.set(b, (buckets.get(b) ?? 0) + ms);
  const seen = new Set();
  for (let at = id; at !== undefined; at = parents.get(at)) {
    const name = info.get(at).name;
    if (seen.has(name)) continue;
    seen.add(name);
    inclusive.set(name, (inclusive.get(name) ?? 0) + ms);
  }
});
const idle = buckets.get("idle") ?? 0;
let frames = null,
  span = total;
if (runPath) {
  const run = JSON.parse(readFileSync(runPath, "utf8"));
  const ev = Object.fromEntries(run.events.map((e) => [e.label, e.t]));
  const t0 = ev["profile-start"],
    t1 = ev["profile-end"];
  frames = run.frames.filter((f) => f.t >= t0 && f.t <= t1).length;
  span = t1 - t0;
}
const result = {
  totalMs: total,
  idleMs: idle,
  busyMs: total - idle,
  frames,
  spanMs: span,
  fps: frames ? (frames * 1000) / span : null,
  busyMsPerFrame: frames ? (total - idle) / frames : null,
  scriptMsPerFrame: frames
    ? (total -
        idle -
        (buckets.get("GC") ?? 0) -
        (buckets.get("(program) native/unattributed") ?? 0)) /
      frames
    : null,
  buckets: [...buckets]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({
      bucket: k,
      ms: v,
      pctOfTotal: (100 * v) / total,
      pctOfBusy: (100 * v) / (total - idle),
    })),
  topSelf: [...self]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([k, v]) => ({ fn: k, ms: v, pctOfBusy: (100 * v) / (total - idle) })),
  inclusiveKey: Object.fromEntries(
    [
      "updateBuffers",
      "traverse",
      "traverseTileset",
      "render",
      "renderFrame",
      "prepareFrame",
      "publish",
      "prepare",
      "commit",
      "sortGaussians",
      "recordHostFrame",
    ].map((k) => [k, inclusive.get(k) ?? 0]),
  ),
  bucketTop: Object.fromEntries(
    [...byBucket].map(([b, m]) => [
      b,
      [...m]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 8)
        .map(([k, v]) => [k, Math.round(v)]),
    ]),
  ),
  topInclusive: [...inclusive]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(([k, v]) => ({ fn: k, ms: v })),
};
writeFileSync(
  profilePath.replace(/\.cpuprofile$/, ".buckets.json"),
  JSON.stringify(result, null, 1),
);
console.log(
  `span ${span.toFixed(0)} ms, profiled ${total.toFixed(0)} ms, idle ${idle.toFixed(0)}, frames ${frames}, fps ${result.fps?.toFixed(1)}, busy/frame ${result.busyMsPerFrame?.toFixed(2)} ms, script/frame ${result.scriptMsPerFrame?.toFixed(2)} ms`,
);
for (const b of result.buckets)
  console.log(
    `${b.ms.toFixed(0).padStart(7)} ms ${b.pctOfBusy.toFixed(1).padStart(5)}% busy  ${b.bucket}`,
  );
console.log("--- top self");
for (const f of result.topSelf)
  console.log(
    `${f.ms.toFixed(0).padStart(7)} ms ${f.pctOfBusy.toFixed(1).padStart(5)}%  ${f.fn}`,
  );
console.log(
  "--- inclusive",
  JSON.stringify(
    Object.fromEntries(
      Object.entries(result.inclusiveKey).map(([k, v]) => [k, Math.round(v)]),
    ),
  ),
);

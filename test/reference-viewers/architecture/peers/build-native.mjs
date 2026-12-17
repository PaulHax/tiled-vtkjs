import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [worktree, outDirArg, mode] = process.argv.slice(2);
const overlapModes = ["--diagnose-uploads", "--diagnose-point-cache"];
if (
  !worktree ||
  !outDirArg ||
  (mode !== undefined && !overlapModes.includes(mode))
)
  throw new Error(
    "usage: build-native.mjs <worktree> <outDir> [" +
      overlapModes.join(" | ") +
      "]",
  );
const diagnoseUploads = mode === "--diagnose-uploads";
const diagnosePointCache = mode === "--diagnose-point-cache";
const root = resolve(worktree);
const outDir = resolve(outDirArg);
const require = createRequire(join(root, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")));

const expectedProbes = new Set();
const appliedProbes = new Map();
const expect = (...probeNames) =>
  probeNames.forEach((probeName) => expectedProbes.add(probeName));
const mark = (probeName) =>
  appliedProbes.set(probeName, (appliedProbes.get(probeName) ?? 0) + 1);

// Numeric counts are exact. "any" requires at least one match.
const replace = (sourceText, from, to, probeName, total = 1) => {
  const found = sourceText.split(from).length - 1;
  if (found === 0) throw new Error("No match for probe " + probeName);
  if (total !== "any" && found !== total)
    throw new Error(
      `Probe ${probeName} matched ${found} times, expected ${total}`,
    );
  mark(probeName);
  return sourceText.split(from).join(to);
};

const CACHE_TAGS = {
  "/src/points/webgpu/pointScene.ts": {
    pages: "point-hierarchy",
    payloads: "point-decoded",
  },
  "/src/tiles3d/selection/tilesetStream.ts": {
    contents: "tiles-decoded",
    subtreeRecords: "tiles-subtrees",
  },
  "/src/surface/surfaceMember.ts": {
    geometry: "terrain-decoded",
  },
  "/src/surface/overlayPyramid.ts": { "": "imagery-decoded" },
};

const tagCacheKinds = (sourceText, modulePath) => {
  const kinds = CACHE_TAGS[modulePath] ?? {};
  let instrumented = "";
  let from = 0;
  for (const match of sourceText.matchAll(/createTileData\b(?!\s*[,}])/g)) {
    if (match.index < from) continue;
    const open = sourceText.indexOf("({\n", match.index);
    if (open < 0) continue;
    const linePrefix = sourceText.slice(
      sourceText.lastIndexOf("\n", match.index) + 1,
      match.index,
    );
    const fieldName = /const (\w+) = $/.exec(linePrefix)?.[1] ?? "";
    const probeName =
      kinds[fieldName] ??
      modulePath.split("/").at(-1).replace(".ts", "") + ":" + fieldName;
    instrumented +=
      sourceText.slice(from, open + 3) + `      cacheKind: "${probeName}",\n`;
    from = open + 3;
    mark(probeName);
  }
  return instrumented + sourceText.slice(from);
};

expect(
  "terrain-source",
  "terrain-height",
  "probe",
  "bench-export",
  "proxy-sources",
);
if (diagnosePointCache)
  expect(
    "point-cache-bytes",
    "cache-content-prefix",
    "point-admission",
    ...Object.values(CACHE_TAGS).flatMap((kinds) => Object.values(kinds)),
  );
if (diagnoseUploads) expect("pending-upload-probe", "upload-kinds");

const plugin = {
  name: "peer-bench-probe",
  enforce: "pre",
  transform(source, id) {
    let instrumented = source;
    if (id.endsWith("/examples/vtk/scene/sceneExplorer.ts")) {
      instrumented = replace(
        instrumented,
        "  void initial().catch(",
        `  globalThis.__probe = {
    map: viewHost, host, viewHost, renderer: host.renderer,
    datasets: () => datasets,
    loading: () => loading,
    error: () => sceneError,
  };
  if (!new URLSearchParams(location.search).has("terrainOnly")) void initial().catch(`,
        "probe",
      );
    }
    if (id.endsWith("/examples/vtk/scene/explorerBasemap.ts")) {
      instrumented = replace(
        instrumented,
        "imagery:\n          mapStyle",
        `imagery: new URLSearchParams(location.search).has("terrainParity")
        ? [{ ...regionalSource(presets["united-states"]), minZoom: 0, coverage: undefined }]
        : mapStyle`,
        "terrain-source",
      );
      instrumented = replace(
        instrumented,
        "geoidOffset: geoid.offsetAt",
        'geoidOffset: ((n) => n === null ? geoid.offsetAt : () => Number(n))(new URLSearchParams(location.search).get("terrainParity"))',
        "terrain-height",
      );
      instrumented = replace(
        instrumented,
        "    lookAt: lookAtExtent,\n",
        "    lookAt: lookAtExtent,\n    bench: { frame, basemap: () => current.content, lookAt, geodeticFromDegrees, geodeticToScene, sceneToGeodetic, navigation, verticalFov },\n",
        "bench-export",
      );
      instrumented = replace(
        instrumented,
        '"https://',
        '"/p/https/',
        "proxy-sources",
        "any",
      );
    }
    if (diagnosePointCache) {
      if (id.endsWith("/src/core/stream/tileCache.ts")) {
        instrumented = replace(
          instrumented,
          "  return cache;",
          "  globalThis.__pointCacheBytes = () => {\n" +
            "    const breakdown = {};\n" +
            "    for (const entry of entries.values()) {\n" +
            '      const kind = entry.id.split(":")[0];\n' +
            "      breakdown[kind] = (breakdown[kind] ?? 0) + entry.bytes;\n" +
            "    }\n" +
            "    return { bytes, maxBytes, breakdown };\n" +
            "  };\n" +
            "  return cache;",
          "point-cache-bytes",
        );
      }
      if (id.endsWith("/src/core/stream/tileData.ts")) {
        instrumented = replace(
          instrumented,
          'const prefix = (nextOwner++).toString(36) + ":";',
          'const prefix = (options.cacheKind ?? "other") + ":" + (nextOwner++).toString(36) + ":";',
          "cache-content-prefix",
        );
      }
      const modulePath = Object.keys(CACHE_TAGS).find((suffix) =>
        id.endsWith(suffix),
      );
      if (modulePath) instrumented = tagCacheKinds(instrumented, modulePath);
      if (id.endsWith("/src/points/webgpu/pointScene.ts")) {
        // A deeper displayed level leaves this node without an ancestor.
        instrumented = replace(
          instrumented,
          "      payloads.update(requests);",
          "      globalThis.__pointAdmission = () => {\n" +
            "        const wanted = Array.from({ length: engine.wanted.size }, (_, i) => engine.wanted.get(i));\n" +
            "        return {\n" +
            "          wanted: wanted.length,\n" +
            "          uncovered: wanted.filter(({ depth, belowDisplayed }) => belowDisplayed > depth).length,\n" +
            "          wantedNonresident: wanted.filter(({ key }) => !payloads.get(key)).map(({ key, depth, leaf, belowDisplayed }) =>\n" +
            "            ({ key, depth, leaf, belowDisplayed, state: payloads.state(key), requested: requests.has(key) })),\n" +
            "        };\n" +
            "      };\n" +
            "      payloads.update(requests);",
          "point-admission",
        );
      }
    }
    if (diagnoseUploads) {
      if (id.endsWith("/src/core/stream/uploadQueue.ts")) {
        instrumented = replace(
          instrumented,
          "  const queued = new Map<UploadJob, Upload>();",
          `  const queued = new Map<UploadJob, Upload>();
  (globalThis as any).__pendingUploads = () => {
    const kinds = {};
    for (const job of queued.keys()) {
      const kind = (job as any).__kind ?? "unknown";
      kinds[kind] = (kinds[kind] ?? 0) + 1;
    }
    return kinds;
  };`,
          "pending-upload-probe",
        );
      }
      if (
        id.includes("/src/") &&
        instrumented.includes("resources.uploads.enqueue({")
      ) {
        const kind = id.split("/").at(-1)?.replace(".ts", "");
        instrumented = replace(
          instrumented,
          "resources.uploads.enqueue({",
          `resources.uploads.enqueue({ __kind: "${kind}",`,
          "upload-kinds",
          "any",
        );
      }
    }
    return instrumented === source ? undefined : instrumented;
  },
};

// Use source imports throughout to share one stream engine.
await build({
  configFile: join(root, "examples/vtk/vite.config.ts"),
  ...(diagnoseUploads || diagnosePointCache
    ? {
        resolve: {
          alias: [
            ["assets", "src/assets/index.ts"],
            ["core", "src/core/index.ts"],
            ["points", "src/points/index.ts"],
            ["scene", "src/scene/index.ts"],
            ["surface", "src/surface/index.ts"],
            ["surface/webgpu", "src/surface/webgpu/index.ts"],
            ["tiles3d", "src/tiles3d/index.ts"],
            ["vector", "src/vector/index.ts"],
            ["webgpu", "src/webgpu/index.ts"],
          ].map(([subpath, modulePath]) => ({
            find: new RegExp("^tiled-vtkjs/" + subpath + "$"),
            replacement: join(root, modulePath),
          })),
        },
      }
    : {}),
  build: { outDir, emptyOutDir: true, sourcemap: "hidden" },
  logLevel: "warn",
  plugins: [plugin],
});
const missing = [...expectedProbes].filter(
  (probeName) => !appliedProbes.has(probeName),
);
if (missing.length) throw new Error("Unapplied probes: " + missing.join(", "));
console.log(
  "BUILT",
  outDir,
  [...appliedProbes]
    .map(([probeName, total]) =>
      total > 1 ? `${probeName}x${total}` : probeName,
    )
    .join(","),
);

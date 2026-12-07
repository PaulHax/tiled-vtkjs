// Builds the tiled-vtkjs explorer of a worktree with the benchmark probe.
// usage: node build-native.mjs <worktree> <outDir>
//
// The probe is read-only apart from two hooks the peer benchmark needs:
//  - globalThis.__probe (map, host, datasets, ...), as in route/build-variant.mjs
//  - map.bench: the scene frame, camera helpers and navigation for pose replay
// Hard-coded https:// sources in explorerBasemap.ts are rewritten to the
// benchmark server's caching proxy (/p/https/<host>/...), which the peer pages
// use too. A spike whose explorer moved these insertion points fails here.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [worktree, outDirArg, mode] = process.argv.slice(2);
const diagnoseUploads = mode === "--diagnose-uploads";
const diagnosePointCache = mode === "--diagnose-point-cache";
if (!worktree || !outDirArg)
  throw new Error("usage: build-native.mjs <worktree> <outDir>");
const root = resolve(worktree);
const outDir = resolve(outDirArg);
const require = createRequire(join(root, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")));
const applied = [];

const replace = (source, from, to, label) => {
  if (!source.includes(from))
    throw new Error("missing insertion point: " + label);
  applied.push(label);
  return source.split(from).join(to);
};

const plugin = {
  name: "peer-bench-probe",
  enforce: "pre",
  transform(source, id) {
    let next = source;
    if (id.endsWith("/examples/vtk/scene/sceneExplorer.ts")) {
      next = replace(
        next,
        "  void initial().catch(",
        `  globalThis.__probe = {
    map: viewHost, host, viewHost, renderer: host.renderer,
    datasets: () => datasets,
    loading: () => loading,
    error: () => sceneError,
  };
  void initial().catch(`,
        "probe",
      );
    }
    if (id.endsWith("/examples/vtk/scene/explorerBasemap.ts")) {
      next = replace(
        next,
        "  geodeticFromDegrees,\n  lookAt,\n",
        "  geodeticFromDegrees,\n  geodeticToScene,\n  sceneToGeodetic,\n  lookAt,\n",
        "bench-imports",
      );
      next = replace(
        next,
        "    lookAt: lookAtExtent,\n",
        "    lookAt: lookAtExtent,\n    bench: { frame, lookAt, geodeticFromDegrees, geodeticToScene, sceneToGeodetic, navigation, member, layer, verticalFov },\n",
        "bench-export",
      );
      next = replace(next, '"https://', '"/p/https/', "proxy-sources");
    }
    if (diagnosePointCache) {
      if (id.endsWith("/src/core/stream/tileCache.ts")) {
        next = replace(
          next,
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
        next = replace(
          next,
          'const prefix = (nextOwner++).toString(36) + ":";',
          'const prefix = (options.cacheKind ?? "other") + ":" + (nextOwner++).toString(36) + ":";',
          "cache-content-prefix",
        );
      }
      for (const [file, labels] of [
        [
          "/src/points/webgpu/pointScene.ts",
          [
            [
              ">({\n    resources,\n    byteLength: hierarchyBytes",
              "point-hierarchy",
            ],
            [
              ">({\n    resources,\n    byteLength: ({ data })",
              "point-decoded",
            ],
          ],
        ],
        [
          "/src/tiles3d/selection/tilesetStream.ts",
          [
            [
              "const contents = createTileData<TilesetPageTile>({\n",
              "tiles-decoded",
            ],
            [
              "}>({\n    resources,\n    member: options.member,\n    change: rebuild",
              "tiles-subtrees",
            ],
          ],
        ],
        [
          "/src/surface/surfaceMember.ts",
          [
            [
              "const geometry = createTileData<SurfacePatch>({\n",
              "terrain-decoded",
            ],
            ["const fallback = createTileData({\n", "terrain-fallback"],
            ["    createTileData({\n", "imagery-decoded"],
          ],
        ],
      ]) {
        if (!id.endsWith(file)) continue;
        for (const [from, label] of labels) {
          const open = from.indexOf("{\n") + 2;
          next = replace(
            next,
            from,
            from.slice(0, open) +
              '      cacheKind: "' +
              label +
              '",\n' +
              from.slice(open),
            label,
          );
        }
      }
      if (id.endsWith("/src/points/webgpu/pointScene.ts")) {
        next = replace(
          next,
          "      payloads.update(requests);",
          "      globalThis.__pointAdmission = () => ({\n" +
            "        saturated: resources.saturated(),\n" +
            "        wantedNonresident: Array.from({ length: engine.wanted.size }, (_, i) => engine.wanted.get(i)).filter(({ key }) => !payloads.get(key)).map(({ key, depth, leaf, belowDisplayed }) =>\n" +
            "          ({ key, depth, leaf, belowDisplayed, state: payloads.state(key), requested: requests.has(key) })),\n" +
            "      });\n" +
            "      payloads.update(requests);",
          "point-admission",
        );
      }
    }
    if (diagnoseUploads) {
      if (id.endsWith("/src/core/stream/uploadQueue.ts")) {
        next = replace(
          next,
          "  const queued = new Set<UploadJob>();",
          `  const queued = new Set<UploadJob>();
  (globalThis as any).__pendingUploads = () => {
    const kinds = {};
    for (const job of queued) {
      const kind = (job as any).__kind ?? "unknown";
      kinds[kind] = (kinds[kind] ?? 0) + 1;
    }
    return kinds;
  };`,
          "pending-upload-probe",
        );
      }
      if (next.includes("resources.uploads.enqueue({")) {
        const kind = id.split("/").at(-1)?.replace(".ts", "");
        next = next.replaceAll(
          "resources.uploads.enqueue({",
          `resources.uploads.enqueue({ __kind: "${kind}",`,
        );
      }
    }
    return next === source ? undefined : next;
  },
};

await build({
  configFile: join(root, "examples/vtk/vite.config.ts"),
  ...(diagnoseUploads || diagnosePointCache
    ? {
        resolve: {
          alias: {
            "tiled-vtkjs/scene": join(root, "src/scene/index.ts"),
            "tiled-vtkjs/webgpu": join(root, "src/webgpu/index.ts"),
          },
        },
      }
    : {}),
  build: { outDir, emptyOutDir: true, sourcemap: "hidden" },
  logLevel: "warn",
  plugins: [plugin],
});
console.log("BUILT", outDir, applied.join(","));

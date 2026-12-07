// Builds the tiled-vtkjs explorer of a worktree with the benchmark probe.
// usage: node build-native.mjs <worktree> <outDir> [R]
//   R: the Gaussian adapter re-reserves a stale speculative arena reservation
//      instead of refusing every unsubmitted tile (evidence/exp3-stuck).
//
// The probe is read-only apart from two hooks the peer benchmark needs:
//  - globalThis.__probe (map, host, datasets, ...), as in route/build-variant.mjs
//  - map.bench: the scene frame, camera helpers and navigation with setCamera and
//    the begin/endInteraction hooks the explorer runs for a real gesture
// Hard-coded https:// sources in explorerBasemap.ts are rewritten to the
// benchmark server's caching proxy (/p/https/<host>/...), which the peer pages
// use too. A spike whose explorer moved these insertion points fails here.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [worktree, outDirArg, patches = ""] = process.argv.slice(2);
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
    map, host, viewHost, renderer, memory, gaussian,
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
    if (id.endsWith("/examples/vtk/webgpu/navigation.ts")) {
      next = replace(
        next,
        "    camera: () => camera,\n",
        `    camera: () => camera,
    setCamera(next: SceneCamera) {
      cancelGestures();
      update(next);
    },
    beginInteraction: () => options.beginInteraction(),
    endInteraction: () => options.endInteraction(),
`,
        "navigation-hooks",
      );
    }
    if (
      patches.includes("R") &&
      id.endsWith("/src/tiles3d/gaussianAdapter.ts")
    ) {
      next = replace(
        next,
        `        if (
          arenaMemory &&
          arenaMemory !== displayedMemory &&
          arenaMemory !== realizedMemory
        ) {
          throw`,
        `        if (
          false &&
          arenaMemory &&
          arenaMemory !== displayedMemory &&
          arenaMemory !== realizedMemory
        ) {
          throw`,
        "R:no-stale-arena-refusal",
      );
    }
    return next === source ? undefined : next;
  },
};

await build({
  configFile: join(root, "examples/vtk/vite.config.ts"),
  build: { outDir, emptyOutDir: true, sourcemap: false },
  logLevel: "warn",
  plugins: [plugin],
});
console.log("BUILT", outDir, applied.join(","));

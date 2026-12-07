// Bundles the peer pages with the reference viewers' installed libraries.
// usage: node build-peers.mjs <viteProjectRoot> <outDir>
// viteProjectRoot is any checkout with vite installed (the tiled-vtkjs worktree).
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [projectRoot, outDir] = process.argv.slice(2);
const require = createRequire(join(resolve(projectRoot), "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")));
await build({
  root: join(here, "pages"),
  configFile: false,
  base: "/",
  logLevel: "warn",
  resolve: { preserveSymlinks: false },
  build: {
    outDir: resolve(outDir),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 1e9,
  },
  worker: { format: "es" },
});
console.log("BUILT", resolve(outDir));

import { cp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const outDir = resolve(process.argv[2]);
const quality = process.argv[3];
await build({
  configFile: false,
  root: join(dirname(fileURLToPath(import.meta.url)), "pages/splat-native"),
  base: "./",
  define: {
    SPLAT_BENCH_QUALITY: quality
      ? JSON.stringify(JSON.parse(quality))
      : "undefined",
  },
  build: { outDir, emptyOutDir: true, target: "esnext", sourcemap: "hidden" },
});
await cp(
  resolve("dist/tiles3dDecodeWorker.classic.js"),
  join(outDir, "tiles3dDecodeWorker.classic.js"),
);

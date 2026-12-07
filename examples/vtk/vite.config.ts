import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Connect, type ProxyOptions } from "vite";
import { globeAssets } from "./webgpu/globeAssets";

const require = createRequire(import.meta.url);
const exampleRoot = dirname(fileURLToPath(import.meta.url));

const vtkJsDir = process.env.VTK_JS_DIR
  ? resolve(process.env.VTK_JS_DIR)
  : dirname(require.resolve("@kitware/vtk.js/package.json"));
const glMatrixDir = dirname(
  require.resolve("gl-matrix/package.json", { paths: [vtkJsDir] }),
);
const lazPerfWasm = resolve(
  dirname(require.resolve("laz-perf/package.json")),
  "lib/web/laz-perf.wasm",
);

// The mesh members decode in a classic worker, so the streamed-scene pages
// need the built artifact rather than the TypeScript source Vite would
// otherwise bundle as a module. `npm run build` produces it.
const decodeWorker = resolve(
  exampleRoot,
  "../../dist/tiles3dDecodeWorker.classic.js",
);

// The same codec libraries the packaged worker stages, served under the path
// the pages inject. Reading them from the dependency keeps a codec update from
// silently leaving the examples on a stale copy.
const codecLibraries = (specifier: string): string =>
  resolve(dirname(fileURLToPath(import.meta.resolve(specifier))), "libs");

const codecs = new Map(
  [
    ["draco_wasm_wrapper.js", "@loaders.gl/draco"],
    ["draco_decoder.wasm", "@loaders.gl/draco"],
    ["basis_encoder.js", "@loaders.gl/textures"],
    ["basis_encoder.wasm", "@loaders.gl/textures"],
  ].map(([name, packageName]) => [
    name!,
    resolve(codecLibraries(packageName!), name!),
  ]),
);

const readDecodeWorker = (): Buffer => {
  try {
    return readFileSync(decodeWorker);
  } catch (cause) {
    throw new Error(
      "The streamed-scene examples need dist/tiles3dDecodeWorker.classic.js — run `npm run build` first.",
      { cause },
    );
  }
};

const samples = globeAssets();

const servedAssets = (): Map<string, () => Buffer> =>
  new Map([
    ["/laz-perf.wasm", () => readFileSync(lazPerfWasm)],
    ...[...samples].map(([path, data]): [string, () => Buffer] => [
      path,
      () => data,
    ]),
    ["/tiles3d-decode-worker.js", readDecodeWorker],
    ...[...codecs].map(
      ([name, source]) =>
        [`/tiles3d-codecs/${name}`, () => readFileSync(source)] as const,
    ),
  ]);

const contentTypes: Readonly<Record<string, string>> = {
  wasm: "application/wasm",
  json: "application/json",
  gltf: "model/gltf+json",
  glb: "model/gltf-binary",
  bin: "application/octet-stream",
};
const contentType = (path: string): string =>
  contentTypes[path.split(".").at(-1) ?? ""] ?? "text/javascript";

const cityProxy: Record<string, ProxyOptions> = {
  "/gaussian-city/": {
    target: "https://3d-tiles-rendererjs-3dgs-plugin.vercel.app",
    changeOrigin: true,
    followRedirects: true,
    proxyTimeout: 120_000,
    rewrite: (path) =>
      path.replace(/^\/gaussian-city\//, "/api/blob/JastrebiaGora/"),
  },
};

const cityProxyRequests: Connect.NextHandleFunction = (
  request,
  response,
  next,
) => {
  const path = request.url?.split("?")[0] ?? "";
  if (!path.startsWith("/gaussian-city/")) return next();
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end();
    return;
  }
  if (
    !/^\/gaussian-city\/(?:tileset\.json|build_summary\.json|tiles\/\d+\/\d+\.glb)$/.test(
      path,
    )
  ) {
    response.writeHead(404);
    response.end();
    return;
  }
  delete request.headers.cookie;
  delete request.headers.authorization;
  next();
};

const presidioData = process.env.TILED_VTKJS_PRESIDIO_DATA;
const presidioTile = /^\/(imagery|terrain)\/(\d+)\/(\d+)\/(\d+)\.(jpg|png)$/;
const presidioTileUrl = (path: string): string | undefined => {
  const tile = presidioTile.exec(path);
  if (!tile) return undefined;
  const [, kind, z, x, y, extension] = tile;
  const width = 2 ** Number(z);
  if (
    Number(z) > 14 ||
    Number(x) >= width ||
    Number(y) >= width ||
    extension !== (kind === "imagery" ? "jpg" : "png")
  )
    return undefined;
  return kind === "imagery"
    ? `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}`
    : `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
};

const servePresidio: Connect.NextHandleFunction = async (
  request,
  response,
  next,
) => {
  const method = request.method;
  if (!presidioData || (method !== "GET" && method !== "HEAD")) return next();
  const path = request.url?.split("?")[0] ?? "";
  const source = presidioTileUrl(path);
  const geoid = path === "/egm96-15.pgm";
  if (!source && !geoid) {
    response.statusCode = 404;
    response.end();
    return;
  }

  try {
    const data = await readFile(resolve(presidioData, "." + path));
    response.setHeader(
      "Content-Type",
      geoid
        ? "application/octet-stream"
        : path.endsWith(".jpg")
          ? "image/jpeg"
          : "image/png",
    );
    response.end(method === "HEAD" ? undefined : data);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return next(error);
  }
  if (!source) {
    response.statusCode = 404;
    response.end();
    return;
  }

  // The frozen replay only contains the tiles used on its recorded route.
  const connection = new AbortController();
  response.once("close", () => connection.abort());
  try {
    const tile = await fetch(source, {
      method,
      signal: AbortSignal.any([connection.signal, AbortSignal.timeout(10_000)]),
    });
    const type = tile.headers.get("content-type") ?? "";
    if (!tile.ok || !/^image\/(?:jpeg|png)\b/.test(type)) {
      await tile.body?.cancel();
      response.statusCode =
        tile.status === 404 || tile.status === 403 ? 404 : 502;
      response.end();
      return;
    }
    const data =
      method === "GET" ? Buffer.from(await tile.arrayBuffer()) : undefined;
    response.setHeader("Content-Type", type);
    response.setHeader("Cache-Control", "public, max-age=900");
    response.end(data);
  } catch {
    if (!response.destroyed) {
      response.statusCode = 502;
      response.end();
    }
  }
};

export default defineConfig({
  root: exampleRoot,
  server: { proxy: cityProxy },
  preview: { proxy: cityProxy },
  plugins: [
    {
      name: "presidio-demo-data",
      configureServer(server) {
        server.middlewares.use("/presidio-data", servePresidio);
      },
      configurePreviewServer(server) {
        server.middlewares.use("/presidio-data", servePresidio);
      },
    },
    {
      name: "gaussian-city-read-only-proxy",
      configureServer(server) {
        server.middlewares.use(cityProxyRequests);
      },
      configurePreviewServer(server) {
        server.middlewares.use(cityProxyRequests);
      },
    },
    {
      name: "example-runtime-assets",
      configureServer(server) {
        for (const [path, read] of servedAssets()) {
          server.middlewares.use(path, (_request, response) => {
            response.setHeader("Content-Type", contentType(path));
            response.end(read());
          });
        }
      },
      generateBundle() {
        for (const [path, read] of servedAssets()) {
          this.emitFile({
            type: "asset",
            fileName: path.slice(1),
            source: read(),
          });
        }
      },
    },
  ],
  resolve: {
    // vtk.js's Vite ESM build is flat (`.../Camera.js`) while its public
    // subpaths are extensionless (`.../Camera`). Resolve those entry points
    // explicitly; imports inside the built modules are already relative .js
    // paths and need no special handling.
    alias: [
      {
        find: /^@kitware\/vtk\.js\/(.+)$/,
        replacement: `${vtkJsDir}/$1.js`,
      },
      {
        find: "@kitware/vtk.js",
        replacement: `${vtkJsDir}/index.js`,
      },
      { find: "gl-matrix", replacement: glMatrixDir },
    ],
    dedupe: ["@kitware/vtk.js"],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    target: "esnext",
    // Names the entry chunk for scripts/verifyChain.mjs, so the chain check
    // reads the bundler's own record instead of guessing the output layout.
    manifest: true,
    rollupOptions: {
      input: {
        explorer: resolve(exampleRoot, "index.html"),
        instrumented: resolve(exampleRoot, "instrumented/index.html"),
        simple: resolve(exampleRoot, "simple/index.html"),
        mesh: resolve(exampleRoot, "mesh/index.html"),
        memory: resolve(exampleRoot, "memory/index.html"),
        combined: resolve(exampleRoot, "combined/index.html"),
        webgpu: resolve(exampleRoot, "webgpu/index.html"),
        webgpuFixtures: resolve(exampleRoot, "webgpu/fixtures.html"),
      },
    },
  },
});

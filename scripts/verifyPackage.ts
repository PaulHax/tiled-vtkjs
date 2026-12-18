import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
  copyFile,
  cp,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { build } from "vite";
import { launchBenchmarkGpu } from "../test/browser/benchmarkGpu.ts";
import type { PackedScene } from "../test/browser/packedScenePage.ts";
import {
  FIXTURE_CODEC_TILES,
  generateTiles3dFixture,
} from "./generateTiles3dFixture.ts";

type EntryTarget = string | Record<string, string>;
type PackageInfo = {
  name: string;
  version: string;
  exports: Record<string, EntryTarget>;
};
type PackageFile = { path: string };
type BundleSummary = { bytes: number; modules: number; sources: string[] };
type LaunchOptions = {
  hiddenFailure: boolean;
  triangleBudget: boolean;
  terminalChild: string;
  frustumEntry: boolean;
  layerFailure: string;
  meshFaces: string;
  pointCapacity: boolean;
};
type CodecResult = {
  primitiveCount: number;
  geometryBytes: number;
  textureBytes: number;
  textureKind?: string;
  rgbaBytes?: number;
};

const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const codecs = [
  "draco_wasm_wrapper.js",
  "draco_decoder.wasm",
  "basis_encoder.js",
  "basis_encoder.wasm",
];
const entrypoints = [
  ".",
  "./core",
  "./webgpu",
  "./scene",
  "./surface",
  "./surface/webgpu",
  "./vector",
  "./assets",
  "./points",
  "./points/copc-worker",
  "./tiles3d",
  "./tiles3d/decode-worker",
];

const SOFTWARE_GPU_FLAGS = [
  "--enable-unsafe-webgpu",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--enable-unsafe-swiftshader",
  "--use-angle=swiftshader",
];

const run = (command: string, params: readonly string[], cwd: string) =>
  execute(command, params, { cwd, maxBuffer: 16 * 1024 * 1024 });

const serve = async (folder: string) => {
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(
        new URL(request.url ?? "/", "http://localhost").pathname,
      );
      if (pathname === "/favicon.ico") {
        response.writeHead(204);
        response.end();
        return;
      }
      const path = resolve(folder, `.${pathname}`);
      if (!path.startsWith(folder + sep)) throw new Error("invalid path");
      const content = await readFile(path);
      const type = path.endsWith(".js")
        ? "text/javascript"
        : path.endsWith(".wasm")
          ? "application/wasm"
          : path.endsWith(".json")
            ? "application/json"
            : "text/html";
      response.writeHead(200, { "Content-Type": type });
      response.end(content);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((finished) =>
    server.listen(0, "127.0.0.1", finished),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Package test server has no TCP address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((finished, fail) =>
        server.close((error) => (error ? fail(error) : finished())),
      ),
  };
};

const exportPath = (packageManifest: PackageInfo, item: string) => {
  const target = packageManifest.exports[item];
  if (typeof target === "string") return target;
  if (target?.default === undefined)
    throw new Error(`Package does not export ${item}`);
  return target.default;
};

// Only these entry points depend on vtk.js.
const rendererExports = ["./webgpu", "./surface/webgpu", "./scene"];
const matchingEntrypoints = (
  manifest: PackageInfo,
  condition: "import" | "types",
) =>
  Object.entries(manifest.exports)
    .filter(([, target]) => typeof target !== "string" && condition in target)
    .map(([item]) => item);
const subpath = (fieldName: string, item: string) =>
  item === "." ? fieldName : `${fieldName}/${item.slice(2)}`;

const vectorPackages = ["/maplibre-gl-style-spec/", "/earcut/"];
const excludedVectorImports = [
  "/points/",
  "/tiles3d/",
  "@kitware/vtk.js",
  "@loaders.gl/",
  "/copc/",
  "/laz-perf/",
];
const excludedCoreImports = [...excludedVectorImports, ...vectorPackages];
const excludedPointImports = [
  "/tiles3d/",
  "@kitware/vtk.js",
  "@loaders.gl/",
  "/ktx-parse/",
  ...vectorPackages,
];
const excludedTileImports = [
  "/points/",
  "@kitware/vtk.js",
  "/copc/",
  "/laz-perf/",
  ...vectorPackages,
];
const forbiddenImports: Record<string, readonly string[]> = {
  ".": excludedCoreImports,
  "./core": excludedCoreImports,
  "./surface": excludedCoreImports,
  "./points": excludedPointImports,
  "./points/copc-worker": excludedPointImports,
  "./tiles3d": excludedTileImports,
  "./assets": excludedTileImports,
  "./vector": excludedVectorImports,
  "./webgpu": [
    "/points/",
    "/tiles3d/",
    "/Rendering/OpenGL/",
    "@loaders.gl/",
    "/copc/",
    "/laz-perf/",
    ...vectorPackages,
  ],
};

const verifyBundleBoundaries = async (
  consumer: string,
  fieldName: string,
  items: readonly string[],
) => {
  const results: Record<string, BundleSummary> = {};
  for (const entrypoint of items) {
    const hostName = entrypoint === "." ? "root" : entrypoint.slice(2);
    const specifier = subpath(fieldName, entrypoint);
    const item = join(consumer, `${hostName.replaceAll("/", "-")}.mjs`);
    await writeFile(
      item,
      `import * as api from ${JSON.stringify(specifier)}; globalThis.publicApi = api;\n`,
    );
    const imports = new Set<string>();
    const result = await build({
      configFile: false,
      root: consumer,
      logLevel: "silent",
      plugins: [
        {
          name: "record-consumer-imports",
          moduleParsed(info) {
            imports.add(info.id);
          },
        },
      ],
      build: {
        write: false,
        sourcemap: true,
        minify: false,
        lib: { entry: item, formats: ["es"] },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap(
      (out) => ("output" in out ? out.output : []),
    );
    const sources = outputs
      .filter((output) => output.type === "chunk")
      .flatMap((chunk) => chunk.map?.sources ?? []);
    const paths = [...imports, ...sources].map((path) =>
      path.replaceAll("\\", "/"),
    );
    const excluded = forbiddenImports[entrypoint] ?? [
      "@kitware/vtk.js",
      ...vectorPackages,
    ];
    const checkedPaths =
      entrypoint === "./webgpu"
        ? // Pass IDs apply to either selector.
          paths.filter(
            (path) =>
              !path.endsWith("/Rendering/OpenGL/HardwareSelector/Constants.js"),
          )
        : paths;
    for (const forbidden of excluded) {
      const offenders = [
        ...new Set(checkedPaths.filter((path) => path.includes(forbidden))),
      ];
      assert(
        offenders.length === 0,
        `${specifier} bundles forbidden domain ${forbidden}: ${offenders.map((path) => path.split(forbidden).at(-1)).join(", ")}`,
      );
    }
    results[hostName] = {
      bytes: outputs
        .filter((output) => output.type === "chunk")
        .reduce((sum, chunk) => sum + Buffer.byteLength(chunk.code), 0),
      modules: imports.size,
      sources,
    };
  }
  return results;
};

const bundleConsumer = async (
  consumer: string,
  packageManifest: PackageInfo,
  storagePage: string,
  fieldName: string,
  outDir: string,
) => {
  const pageSource = (
    await readFile(join(root, "test/browser", storagePage), "utf8")
  ).replaceAll('"tiled-vtkjs/', `"${packageManifest.name}/`);
  const item = join(consumer, `${fieldName}.ts`);
  await writeFile(item, pageSource);
  await build({
    configFile: false,
    root: consumer,
    logLevel: "silent",
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      lib: { entry: item, fileName: () => `${fieldName}.js`, formats: ["es"] },
    },
  });
};

const verifyInBrowser = async (
  consumer: string,
  installed: string,
  packageManifest: PackageInfo,
  evidenceDirectory: string | undefined,
  {
    hiddenFailure,
    triangleBudget,
    terminalChild,
    frustumEntry,
    layerFailure,
    meshFaces,
    pointCapacity,
  }: LaunchOptions,
) => {
  const out = join(consumer, "browser");
  await bundleConsumer(
    consumer,
    packageManifest,
    "packedScenePage.ts",
    "scene",
    out,
  );
  await copyFile(
    join(installed, exportPath(packageManifest, "./tiles3d/decode-worker")),
    join(out, "tiles3dDecodeWorker.classic.js"),
  );
  await mkdir(join(out, "tiles3d-codecs"));
  for (const codec of codecs)
    await copyFile(
      join(installed, "dist/tiles3d-codecs", codec),
      join(out, "tiles3d-codecs", codec),
    );
  await writeFile(
    join(out, "index.html"),
    '<!doctype html><style>html,body,#view{margin:0;width:128px;height:128px;overflow:hidden}</style><div id="view"></div><script type="module" src="scene.js"></script>',
  );
  await generateTiles3dFixture(join(out, "codec-fixture"));
  const server = await serve(out);
  let disposeBrowser: (() => Promise<void>) | undefined;
  try {
    const hardware = process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1";
    const gpu = hardware ? await launchBenchmarkGpu(chromium) : undefined;
    const browser =
      gpu?.browser ??
      (await chromium.launch({
        headless: true,
        args: SOFTWARE_GPU_FLAGS,
      }));
    disposeBrowser = gpu?.close ?? (() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 128, height: 128 },
    });
    const failures: string[] = [];
    const tileRequests: string[] = [];
    page.on("pageerror", (error) => failures.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(message.text());
    });
    page.on("request", (request) => tileRequests.push(request.url()));
    page.on("response", (response) => {
      if (response.status() >= 400)
        failures.push(`${response.status()} ${response.url()}`);
    });
    const pageUrl = new URL("/index.html", server.origin);
    if (hiddenFailure) pageUrl.searchParams.set("hiddenFailure", "1");
    if (triangleBudget) pageUrl.searchParams.set("triangleBudget", "1");
    if (terminalChild) pageUrl.searchParams.set("terminalChild", terminalChild);
    if (frustumEntry) pageUrl.searchParams.set("frustumEntry", "1");
    if (meshFaces) pageUrl.searchParams.set("meshFaces", meshFaces);
    if (pointCapacity) pageUrl.searchParams.set("pointCapacity", "1");
    await page.goto(pageUrl.href, { waitUntil: "commit" });
    if (hardware) {
      const adapter = await page.evaluate(async () => {
        const adapter = await navigator.gpu.requestAdapter();
        return (
          adapter && {
            vendor: adapter.info.vendor,
            fallback: adapter.info.isFallbackAdapter,
          }
        );
      });
      assert.deepEqual(adapter, { vendor: "nvidia", fallback: false });
    }
    await page
      .locator("html[data-ready='true']")
      .waitFor({ timeout: 30_000 })
      .catch((error) => {
        throw new Error(
          failures.join("\n") || "packed fixture did not initialize",
          { cause: error },
        );
      });
    const invocation = async <Method extends keyof PackedScene>(
      method: Method,
    ) => {
      const outputData: unknown = await page.evaluate(async (method) => {
        const viewer: PackedScene = Reflect.get(globalThis, "packedScene");
        const inputValue: unknown = await viewer[method]();
        return inputValue;
      }, method);
      return outputData as Awaited<ReturnType<PackedScene[Method]>>;
    };
    if (frustumEntry)
      return { frustum: await invocation("recordFrustumEntry") };
    if (triangleBudget) {
      await invocation("root");
      const otherLast = await invocation("budgetOtherLast");
      await page.reload({ waitUntil: "commit" });
      await page.locator("html[data-ready='true']").waitFor();
      await invocation("root");
      const otherFirst = await invocation("budgetOtherFirst");
      assert.deepEqual(otherLast.during.pixels.mesh, [0, 255, 0, 255]);
      assert.deepEqual(
        otherLast.after.pixels.mesh,
        otherFirst.after.pixels.mesh,
      );
      assert.deepEqual(otherFirst.after.pixels.mesh, [0, 255, 0, 255]);
      return { budgetHistory: { otherLast, otherFirst } };
    }
    if (layerFailure) {
      await invocation("root");
      const failure = await invocation(
        layerFailure === "prepare" ? "failPrepare" : "failCommit",
      );
      return { layerFailure: failure };
    }
    if (meshFaces) {
      await invocation("root");
      return { faces: await invocation("recordMeshFaces") };
    }
    if (pointCapacity) {
      await invocation("root");
      return { capacity: await invocation("recordPointCapacity") };
    }
    const rootState = await invocation("root");
    assert.deepEqual(rootState.pixels.point, [255, 0, 0, 255]);
    assert.deepEqual(rootState.pixels.mesh, [0, 255, 0, 255]);
    assert.equal(rootState.picks.point?.status, "hit");
    assert.equal(rootState.picks.mesh?.status, "hit");
    if (evidenceDirectory)
      await page
        .locator("canvas")
        .screenshot({ path: join(evidenceDirectory, "packed-parent.png") });

    const { moved, restored, requests } = await invocation("translateRoot");
    assert.deepEqual(requests, []);
    assert.deepEqual(moved.pixels.mesh, rootState.pixels.mesh);
    assert.deepEqual(restored.pixels.mesh, rootState.pixels.mesh);
    assert.equal(moved.picks.mesh?.status, "hit");
    assert.equal(restored.picks.mesh?.status, "hit");
    const z = rootState.picks.mesh.scenePoint[2];
    assert(Math.abs(moved.picks.mesh.scenePoint[2] - z + 0.1) < 1e-5);
    assert(Math.abs(restored.picks.mesh.scenePoint[2] - z) < 1e-5);

    const waiting = await invocation("requestRefinement");
    assert.deepEqual(
      waiting.requestedChildren,
      terminalChild === "empty" ? ["left.glb"] : ["left.glb", "right.glb"],
    );
    assert.deepEqual(waiting.pixels.mesh, [0, 255, 0, 255]);
    if (hiddenFailure) await invocation("hideAndResume");
    const refined = await invocation("refined");
    assert.deepEqual(refined.pixels.mesh, [0, 0, 255, 255]);
    if (terminalChild === "failed")
      assert.match(refined.errors.join("\n"), /HTTP 404/);
    assert.deepEqual(refined.pixels.point, [255, 0, 0, 255]);
    assert.equal(refined.picks.point?.status, "hit");
    assert.equal(refined.picks.mesh?.status, "hit");
    if (evidenceDirectory)
      await page
        .locator("canvas")
        .screenshot({ path: join(evidenceDirectory, "packed-refined.png") });
    const codecResults: (CodecResult & { codec: string })[] = [];
    for (const [codec, file] of Object.entries(FIXTURE_CODEC_TILES)) {
      const decoded = await page.evaluate(
        async ({ origin, file }) => {
          const contentUrl = `${origin}/codec-fixture/content/${file}.glb`;
          const content = await (await fetch(contentUrl)).arrayBuffer();
          const worker = new Worker(`${origin}/tiles3dDecodeWorker.classic.js`);
          try {
            return await new Promise<CodecResult>((done, reject) => {
              worker.onmessageerror = () =>
                reject(new Error("Packed codec result could not be read"));
              worker.onerror = (event) => reject(new Error(event.message));
              worker.onmessage = (event) => {
                if (event.data.kind !== "complete") {
                  reject(new Error(JSON.stringify(event.data)));
                  return;
                }
                const result = event.data.result;
                const texture = result.primitives[0]?.material.baseColorTexture;
                done({
                  primitiveCount: result.primitives.length,
                  geometryBytes: result.byteEstimate.geometry,
                  textureBytes: result.byteEstimate.textures,
                  textureKind: texture?.kind,
                  rgbaBytes: texture?.rgba?.byteLength,
                });
              };
              worker.postMessage(
                {
                  kind: "decode",
                  jobId: 1,
                  request: {
                    content,
                    contentUrl,
                    requestPolicy: {
                      rootOrigin: origin,
                      rootDirectory: "/codec-fixture/",
                      allowedOrigins: [origin],
                      restrictContentToRoot: true,
                      requestRules: {},
                    },
                    revision: "packed-codecs",
                    accumulatedTransform: [
                      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
                    ],
                    tilesetToScene: [
                      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
                    ],
                    textureCapabilities: {
                      capabilityKey: "packed-rgba",
                      compressedFormats: [],
                    },
                    wasm: {
                      draco: {
                        wrapperUrl: `${origin}/tiles3d-codecs/draco_wasm_wrapper.js`,
                        wasmUrl: `${origin}/tiles3d-codecs/draco_decoder.wasm`,
                      },
                      basis: {
                        encoderUrl: `${origin}/tiles3d-codecs/basis_encoder.js`,
                        wasmUrl: `${origin}/tiles3d-codecs/basis_encoder.wasm`,
                      },
                    },
                  },
                },
                [content],
              );
            });
          } finally {
            worker.terminate();
          }
        },
        { origin: server.origin, file },
      );
      assert.equal(decoded.primitiveCount, 2);
      assert(decoded.geometryBytes > 0);
      assert.equal(decoded.textureKind, "rgba");
      assert.equal(decoded.rgbaBytes, 16 * 16 * 4);
      codecResults.push({ codec, ...decoded });
    }
    for (const codec of codecs)
      assert(
        tileRequests.some((url) => url.endsWith(`/tiles3d-codecs/${codec}`)),
        `packed codec asset ${codec} must be fetched`,
      );
    assert(
      tileRequests.every((url) => url.startsWith(server.origin + "/")),
      "codec decoding must stay on the staged consumer origin",
    );
    const released = await invocation("releasePoint");
    assert.deepEqual(released.pixels.point, [0, 0, 0, 255]);
    const disposed = await invocation("dispose");
    assert.deepEqual(disposed.pixels.mesh, [0, 0, 0, 255]);
    assert(
      tileRequests.some((url) =>
        url.endsWith("/tiles3dDecodeWorker.classic.js"),
      ),
      "default worker URL must reach the staged packed worker",
    );
    assert.deepEqual(failures, []);
    return {
      root: rootState,
      waiting,
      refined,
      released,
      disposed,
      codecResults,
      requests: tileRequests,
    };
  } finally {
    await disposeBrowser?.();
    await server.close();
  }
};

const verifyVectorMap = async (consumer: string, manifest: PackageInfo) => {
  const out = join(consumer, "vector-browser");
  await bundleConsumer(
    consumer,
    manifest,
    "packedVectorPage.ts",
    "vector",
    out,
  );
  await writeFile(
    join(out, "index.html"),
    '<!doctype html><style>html,body{margin:0}canvas{width:128px;height:128px}</style><canvas></canvas><script type="module" src="vector.js"></script>',
  );
  await mkdir(join(out, "tiles/14/2621"), { recursive: true });
  await copyFile(
    join(root, "test/fixtures/vector/omt-z14.mvt"),
    join(out, "tiles/14/2621/6331.mvt"),
  );
  await cp(join(root, "test/fixtures/vector/glyphs"), join(out, "glyphs"), {
    recursive: true,
  });
  const httpServer = await serve(out);
  const chromiumInstance = await chromium.launch({
    headless: true,
    args: SOFTWARE_GPU_FLAGS,
  });
  try {
    const page = await chromiumInstance.newPage({
      viewport: { width: 128, height: 128 },
    });
    const failures: string[] = [];
    page.on("pageerror", (error) => failures.push(error.message));
    await page.goto(new URL("/index.html", httpServer.origin).href);
    await page
      .locator("html:is([data-result],[data-error])")
      .waitFor({ state: "attached", timeout: 30_000 });
    const error = await page.locator("html").getAttribute("data-error");
    assert.equal(error, null, error ?? "");
    const outputData = JSON.parse(
      (await page.locator("html").getAttribute("data-result"))!,
    ) as {
      water: number[];
      land: number[];
      labelPixels: number;
      attributions: string[];
    };
    assert.deepEqual(outputData.water, [0x30, 0x70, 0xd0, 255]);
    assert.deepEqual(outputData.land, [0xf2, 0xef, 0xe9, 255]);
    assert.ok(
      outputData.labelPixels > 20,
      `City label produced only ${outputData.labelPixels} pixels`,
    );
    assert.deepEqual(outputData.attributions, ["Synthetic Tiles"]);
    assert.deepEqual(failures, []);
    return outputData;
  } finally {
    await chromiumInstance.close();
    await httpServer.close();
  }
};

export const verifyPackedPackage = async ({
  evidenceDirectory = process.env.STREAMING_PACKAGE_EVIDENCE_DIR,
  browserValidation = true,
  hiddenFailure = false,
  triangleBudget = false,
  terminalChild = "",
  frustumEntry = false,
  layerFailure = "",
  meshFaces = "",
  pointCapacity = false,
} = {}) => {
  const directory = await mkdtemp(join(tmpdir(), "streaming-package-"));
  const browserOptions: LaunchOptions = {
    hiddenFailure,
    triangleBudget,
    terminalChild,
    frustumEntry,
    layerFailure,
    meshFaces,
    pointCapacity,
  };
  try {
    if (evidenceDirectory) await mkdir(evidenceDirectory, { recursive: true });
    const packed: { filename: string; name: string; files: PackageFile[] } =
      JSON.parse(
        (
          await run(
            "npm",
            [
              "pack",
              "--ignore-scripts",
              "--json",
              "--pack-destination",
              directory,
            ],
            root,
          )
        ).stdout,
      )[0];
    assert(
      !packed.files.some((file) => /^(examples|scripts)\//.test(file.path)),
      "examples and tooling are unpublished",
    );
    const tarball = join(directory, packed.filename);
    const consumer = join(directory, "consumer");
    await mkdir(consumer);
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify({
        name: "streaming-consumer-check",
        private: true,
        type: "module",
      }),
    );
    await run(
      "npm",
      [
        "install",
        "--prefer-offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        tarball,
      ],
      consumer,
    );
    const installed = join(consumer, "node_modules", packed.name);
    const packageManifest: PackageInfo = JSON.parse(
      await readFile(join(installed, "package.json"), "utf8"),
    );
    for (const entrypoint of entrypoints) {
      const entry = packageManifest.exports[entrypoint];
      assert(entry, `missing package export ${entrypoint}`);
      for (const target of typeof entry === "string"
        ? [entry]
        : Object.values(entry))
        await stat(join(installed, target));
    }
    for (const codec of codecs) {
      const target =
        packageManifest.exports[`./tiles3d/codecs/${codec}`] ??
        packageManifest.exports["./tiles3d/codecs/*"];
      assert(target, `codec ${codec} must be resolvable through exports`);
      const destination = (
        typeof target === "string" ? target : target.default!
      ).replace("*", codec);
      await stat(join(installed, destination));
    }
    const name = packageManifest.name;
    const rendererFree = matchingEntrypoints(packageManifest, "import").filter(
      (item) => !rendererExports.includes(item),
    );
    const typed = matchingEntrypoints(packageManifest, "types");
    const rendererTyped = typed.filter((item) => !rendererFree.includes(item));
    // Exercise every typed import.
    const checkTypes = async (
      inputFile: string,
      items: readonly string[],
      context: "all" | "package",
      extraLines: readonly string[] = [],
    ) => {
      await writeFile(
        join(consumer, inputFile),
        [
          ...items.map(
            (item, itemIndex) =>
              `import * as entry${itemIndex} from ${JSON.stringify(subpath(name, item))};`,
          ),
          `void [${items.map((_, itemIndex) => `entry${itemIndex}`).join(", ")}];`,
          ...extraLines,
        ].join("\n"),
      );
      const project = join(consumer, `${inputFile}.tsconfig.json`);
      await writeFile(
        project,
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            skipLibCheck: false,
            noEmit: true,
          },
          include: [inputFile],
        }),
      );
      const problem = await run(
        join(root, "node_modules/.bin/tsc"),
        ["-p", project],
        consumer,
      ).then(
        () => undefined,
        (error: { stdout?: string }) => error.stdout ?? String(error),
      );
      if (problem === undefined) return;
      const failures = problem
        .split("\n")
        .filter((pathLine) => pathLine.trim() !== "")
        .filter(
          (pathLine) =>
            context === "all" || pathLine.startsWith(`node_modules/${name}/`),
        );
      assert(
        failures.length === 0,
        `${inputFile} failed type checking\n${failures.join("\n")}`,
      );
    };
    await checkTypes(
      "consumer.ts",
      typed.filter((item) => rendererFree.includes(item)),
      "all",
      [
        `import { type Bounds, type Vec3 } from ${JSON.stringify(name)};`,
        `import { createHttpTileSource, type TileSource } from ${JSON.stringify(name + "/points")};`,
        `import { serveCopcTileSourceWorker } from ${JSON.stringify(name + "/points/copc-worker")};`,
        `import { DecodeWorkerPool } from ${JSON.stringify(name + "/tiles3d")};`,
        `const vector: Vec3 = [0, 0, 0]; const bounds: Bounds = { min: vector, max: vector };`,
        `const source: TileSource | null = null;`,
        `void [bounds, source, createHttpTileSource, serveCopcTileSourceWorker, DecodeWorkerPool];`,
      ],
    );
    const resolver = join(consumer, "resolve.mjs");
    await writeFile(
      resolver,
      [
        'import assert from "node:assert/strict";',
        'import { stat } from "node:fs/promises";',
        'import { fileURLToPath } from "node:url";',
        `const name = ${JSON.stringify(name)};`,
        'assert.throws(() => import.meta.resolve("@kitware/vtk.js"), { code: "ERR_MODULE_NOT_FOUND" });',
        'for (const old of ["vtk", "copc-worker", "tiles3d-decode-worker"]) assert.throws(() => import.meta.resolve(`${name}/${old}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });',
        "for (const entry of [name, `${name}/core`, `${name}/points`, `${name}/tiles3d`, `${name}/vector`]) await import(entry);",
        `const assets = ["tiles3d/decode-worker", ...${JSON.stringify(codecs)}.map((file) => "tiles3d/codecs/" + file)];`,
        "const resolved = [];",
        'for (const asset of assets) { const path = fileURLToPath(import.meta.resolve(`${name}/${asset}`)); await stat(path); resolved.push({ asset, filename: path.split("/").at(-1) }); }',
        "console.log(JSON.stringify(resolved));",
      ].join("\n"),
    );
    const assetPaths: { asset: string; filename: string }[] = JSON.parse(
      (await run(process.execPath, [resolver], consumer)).stdout,
    );
    await mkdir(join(consumer, "node_modules/@kitware"), { recursive: true });
    await symlink(
      await realpath(join(root, "node_modules/@kitware/vtk.js")),
      join(consumer, "node_modules/@kitware/vtk.js"),
    );
    // Skip conflicting WebGPU types from vtk.js and lib.dom.
    await checkTypes("renderer.ts", rendererTyped, "package");
    const bundles = await verifyBundleBoundaries(consumer, name, [
      ...rendererFree,
      "./webgpu",
    ]);
    const browser = browserValidation
      ? await verifyInBrowser(
          consumer,
          installed,
          packageManifest,
          evidenceDirectory,
          browserOptions,
        )
      : null;
    const testCase =
      hiddenFailure ||
      triangleBudget ||
      terminalChild ||
      frustumEntry ||
      layerFailure ||
      meshFaces ||
      pointCapacity;
    const vectorMap =
      browserValidation && !testCase
        ? await verifyVectorMap(consumer, packageManifest)
        : null;
    const result = {
      package: name,
      version: packageManifest.version,
      tarball: packed.filename,
      tarballSha256: createHash("sha256")
        .update(await readFile(tarball))
        .digest("hex"),
      exports: Object.keys(packageManifest.exports),
      fileCount: packed.files.length,
      declarations: {
        skipLibCheck: false,
        rendererFree: { vtkInstalled: false, entrypoints: rendererFree },
        renderer: {
          vtkInstalled: true,
          errorsCounted: "this package's declarations",
          entrypoints: rendererTyped,
        },
      },
      resolvedAssets: assetPaths,
      retiredExports: ["/vtk", "/copc-worker", "/tiles3d-decode-worker"],
      bundles,
      browser,
      vectorBasemap: vectorMap,
    };
    if (evidenceDirectory) {
      await copyFile(tarball, join(evidenceDirectory, packed.filename));
      await writeFile(
        join(evidenceDirectory, "packed-package.json"),
        JSON.stringify(result, null, 2) + "\n",
      );
    }
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = await verifyPackedPackage({
    browserValidation: !process.argv.includes("--contracts-only"),
  });
  console.log(
    JSON.stringify(
      {
        package: result.package,
        version: result.version,
        tarballSha256: result.tarballSha256,
        files: result.fileCount,
        exports: result.exports,
        bundleBytes: Object.fromEntries(
          Object.entries(result.bundles).map(([name, bundle]) => [
            name,
            bundle.bytes,
          ]),
        ),
        declarations: result.declarations,
        resolvedAssets: result.resolvedAssets,
        browser: result.browser ? "passed" : "skipped",
        vectorBasemap: result.vectorBasemap ? "passed" : "skipped",
      },
      null,
      2,
    ),
  );
}

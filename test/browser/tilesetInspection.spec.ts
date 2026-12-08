import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Browser } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { browserFor, closeBrowsers } from "./browserSession";

const MAX_PREFIX = 128 * 1024;
const MAX_DOCUMENT = 8 * 1024 * 1024;
const OPTIONAL_EXTENSION = "TEST_material_hint";

const manifest = (root: object, version = "1.1") =>
  JSON.stringify({ asset: { version }, geometricError: 100, root });

const tile = (fields: object = {}) => ({
  geometricError: 0,
  boundingVolume: { sphere: [0, 0, 0, 2] },
  ...fields,
});

function glb({
  optional = false,
  required = false,
  pad = 0,
}: { optional?: boolean; required?: boolean; pad?: number } = {}): Buffer {
  const positions = Float32Array.of(-0.7, 0, 0.6, 0.7, 0, 0.6, 0, 0, -0.7);
  const positionBytes = Buffer.from(positions.buffer);
  const binary = Buffer.alloc(positionBytes.length + pad);
  positionBytes.copy(binary);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      materials: [
        {
          doubleSided: true,
          pbrMetallicRoughness: { baseColorFactor: [0.9, 0.15, 0.04, 1] },
          extensions: {
            KHR_materials_unlit: {},
            ...(optional || required ? { [OPTIONAL_EXTENSION]: {} } : {}),
          },
        },
      ],
      extensionsUsed: [
        "KHR_materials_unlit",
        ...(optional || required ? [OPTIONAL_EXTENSION] : []),
      ],
      extensionsRequired: [
        "KHR_materials_unlit",
        ...(required ? [OPTIONAL_EXTENSION] : []),
      ],
      buffers: [{ byteLength: binary.length }],
      bufferViews: [
        { buffer: 0, byteLength: positionBytes.length, target: 34962 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: "VEC3",
          min: [-0.7, 0, -0.7],
          max: [0.7, 0, 0.6],
        },
      ],
    }),
  );
  const jsonEnd = 20 + Math.ceil(json.length / 4) * 4;
  const output = Buffer.alloc(jsonEnd + 8 + binary.length, 0x20);
  output.write("glTF", 0, "ascii");
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(jsonEnd - 20, 12);
  output.write("JSON", 16, "ascii");
  json.copy(output, 20);
  output.writeUInt32LE(binary.length, jsonEnd);
  output.writeUInt32LE(0x004e4942, jsonEnd + 4);
  binary.copy(output, jsonEnd + 8);
  return output;
}

type Fixture = {
  body: Buffer | string;
  contentType: string;
  mode?: "chunked" | "ignores-range" | "invalid-range";
};

type RequestObservation = {
  path: string;
  range?: string;
  sent: number;
};

const fixtures = new Map<string, Fixture>();
const observations: RequestObservation[] = [];
const documentFixture = (
  path: string,
  body: string | Buffer,
  mode?: Fixture["mode"],
) => fixtures.set(path, { contentType: "application/json", body, mode });
const contentFixture = (path: string, body: Buffer, mode?: Fixture["mode"]) =>
  fixtures.set(path, { contentType: "application/octet-stream", body, mode });

function rangeResponse(
  response: ServerResponse,
  fixture: Fixture,
  observation: RequestObservation,
) {
  const bytes = Buffer.isBuffer(fixture.body)
    ? fixture.body
    : Buffer.from(fixture.body);
  const headers = {
    "Content-Type": fixture.contentType,
    "Cache-Control": "no-store",
  };
  if (fixture.mode === "chunked") {
    response.writeHead(200, headers);
    const midpoint = Math.floor(bytes.length / 2);
    response.write(bytes.subarray(0, midpoint));
    response.end(bytes.subarray(midpoint));
    observation.sent = bytes.length;
    return;
  }
  if (fixture.mode === "ignores-range") {
    response.writeHead(200, headers);
    const prefix = bytes.subarray(0, MAX_PREFIX);
    response.write(prefix);
    observation.sent = prefix.length;
    return;
  }
  if (!observation.range) {
    response
      .writeHead(200, { ...headers, "Content-Length": bytes.length })
      .end(bytes);
    observation.sent = bytes.length;
    return;
  }
  const match = /^bytes=(\d+)-(\d+)$/.exec(observation.range);
  if (!match) {
    response.writeHead(416).end();
    return;
  }
  const start = Number(match[1]);
  const end = Math.min(Number(match[2]), bytes.length - 1);
  const requested = bytes.subarray(start, end + 1);
  const advertisedStart = fixture.mode === "invalid-range" ? start + 1 : start;
  const advertisedEnd = fixture.mode === "invalid-range" ? end + 1 : end;
  response
    .writeHead(206, {
      ...headers,
      "Accept-Ranges": "bytes",
      "Content-Length": requested.length,
      "Content-Range":
        "bytes " + advertisedStart + "-" + advertisedEnd + "/" + bytes.length,
    })
    .end(requested);
  observation.sent = requested.length;
}

let browser: Browser;
let server: Server;
let origin: string;
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "tileset-inspection-"));
  const vtk = resolve("node_modules/@kitware/vtk.js");
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      target: "esnext",
      lib: {
        entry: resolve("test/browser/tilesetInspectionPage.mjs"),
        fileName: "inspection",
        formats: ["es"],
      },
    },
    resolve: {
      alias: [
        { find: /^@kitware\/vtk\.js\/(.+)$/, replacement: vtk + "/$1.js" },
        { find: "@kitware/vtk.js", replacement: join(vtk, "index.js") },
      ],
    },
  });
  const worker = await readFile(resolve("dist/tiles3dDecodeWorker.classic.js"));
  const entry = await readFile(join(directory, "inspection.js"));
  const page = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{width:128px;height:128px}</style>
<main></main><script type="module" src="/inspection.js"></script>`;
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/") {
      response.writeHead(200, { "Content-Type": "text/html" }).end(page);
      return;
    }
    if (path === "/inspection.js" || path === "/tiles3d-decode.js") {
      response
        .writeHead(200, { "Content-Type": "text/javascript" })
        .end(path === "/inspection.js" ? entry : worker);
      return;
    }
    const fixture = fixtures.get(path);
    if (!fixture) {
      response.writeHead(404).end();
      return;
    }
    const observation = { path, range: request.headers.range, sent: 0 };
    observations.push(observation);
    rangeResponse(response, fixture, observation);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Inspection fixtures could not bind a loopback port");
  origin = "http://127.0.0.1:" + address.port;
  browser = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  server?.closeAllConnections();
  if (server) await new Promise<void>((done) => server.close(() => done()));
  if (directory) await rm(directory, { force: true, recursive: true });
});

beforeEach(() => {
  fixtures.clear();
  observations.length = 0;
});

const evaluateFixture = async (action: "inspect" | "render", path: string) => {
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  const workers: string[] = [];
  page.on("worker", (worker) => workers.push(new URL(worker.url()).pathname));
  try {
    await page.goto(origin);
    await page.waitForFunction(() => "tilesetInspectionFixture" in window);
    const outcome = await page.evaluate(
      ([action, path]) =>
        Reflect.get(window, "tilesetInspectionFixture")[action](path),
      [action, path] as const,
    );
    return { ...outcome, workers };
  } finally {
    await page.close();
  }
};

it("reports legacy tileset features and samples only bounded content headers in the classic worker", async () => {
  const prefix = "/inspect/wide/";
  const children = Array.from({ length: 20 }, (_, i) =>
    tile({
      refine: i === 0 ? "REPLACE" : "ADD",
      content: { url: "tile-" + i + ".bin" },
    }),
  );
  documentFixture(
    prefix + "tileset.json",
    manifest(
      tile({
        geometricError: 30,
        refine: "ADD",
        content: { url: "root.bin" },
        children,
      }),
      "1.0",
    ),
  );
  const body = glb({ optional: true, pad: 2 * MAX_PREFIX });
  for (const [index] of children.entries())
    contentFixture(prefix + "tile-" + index + ".bin", body);
  contentFixture(prefix + "root.bin", body);
  const result = await evaluateFixture("inspect", prefix + "tileset.json");
  expect(result.error).toBeUndefined();
  expect(result.workers).toContain("/tiles3d-decode.js");
  expect(result.report).toMatchObject({
    version: "1.0",
    truncated: true,
    refinementModes: expect.arrayContaining(["ADD", "REPLACE"]),
    gltfExtensionsRequired: ["KHR_materials_unlit"],
    gltfExtensionsUsed: expect.arrayContaining([
      "KHR_materials_unlit",
      OPTIONAL_EXTENSION,
    ]),
  });
  expect(
    result.report.unsupported.some(({ feature }: { feature: string }) =>
      feature.includes(OPTIONAL_EXTENSION),
    ),
  ).toBe(true);
  expect(result.report.sampledContents).toHaveLength(16);
  expect(
    result.report.sampledContents.map(({ type }: { type: string }) => type),
  ).toEqual(Array(16).fill("glb"));
  const reads = observations.filter(
    ({ path }) => !path.endsWith("/tileset.json"),
  );
  expect(new Set(reads.map(({ path }) => path)).size).toBe(16);
  expect(reads.some(({ path }) => path.endsWith("/tile-19.bin"))).toBe(false);
  for (const read of reads) {
    const range = /^bytes=(\d+)-(\d+)$/.exec(read.range ?? "");
    expect(range).not.toBeNull();
    expect(Number(range?.[2])).toBeLessThan(MAX_PREFIX);
    expect(read.sent).toBeLessThanOrEqual(MAX_PREFIX);
  }
});

it("does not read content beneath the inspection levels", async () => {
  const prefix = "/inspect/deep/";
  const branch = (index: number): object =>
    tile({
      geometricError: 7 - index,
      content: { uri: "level-" + index + ".glb" },
      ...(index === 7 ? {} : { children: [branch(index + 1)] }),
    });
  documentFixture(prefix + "tileset.json", manifest(branch(0)));
  for (let level = 0; level <= 7; level += 1) {
    contentFixture(prefix + "level-" + level + ".glb", glb());
  }
  const result = await evaluateFixture("inspect", prefix + "tileset.json");
  expect(result.error).toBeUndefined();
  expect(result.report.truncated).toBe(true);
  expect(result.report.sampledContents).toHaveLength(6);
  expect(new Set(observations.map(({ path }) => path))).toEqual(
    new Set([
      prefix + "tileset.json",
      ...Array.from(
        { length: 6 },
        (_, depth) => prefix + "level-" + depth + ".glb",
      ),
    ]),
  );
});

it("inspects a server that ignores Range without waiting for its binary tail", async () => {
  const prefix = "/inspect/no-range/";
  documentFixture(
    prefix + "tileset.json",
    manifest(tile({ content: { uri: "root.glb" } })),
  );
  contentFixture(
    prefix + "root.glb",
    glb({ optional: true, pad: MAX_PREFIX * 2 }),
    "ignores-range",
  );
  const result = await evaluateFixture("inspect", prefix + "tileset.json");
  expect(result.error).toBeUndefined();
  expect(result.report.gltfExtensionsUsed).toContain(OPTIONAL_EXTENSION);
  expect(
    observations.find(({ path }) => path.endsWith("/root.glb")),
  ).toMatchObject({
    range: expect.stringMatching(/^bytes=/),
    sent: MAX_PREFIX,
  });
});

it("sniffs extensionless GLB bytes but reports the strict content URI profile", async () => {
  const prefix = "/inspect/extensionless/";
  documentFixture(
    prefix + "tileset.json",
    manifest(tile({ refine: "REPLACE", content: { uri: "model" } })),
  );
  contentFixture(prefix + "model", glb());

  const result = await evaluateFixture("inspect", prefix + "tileset.json");
  expect(result.error).toBeUndefined();
  expect(result.report.sampledContents).toHaveLength(1);
  expect(result.report.sampledContents[0].type).toBe("glb");
  expect(result.report.unsupported).toContainEqual({
    feature: "content.uri extension",
    path: "root.content.uri",
  });
});

it("inspects valid CORS content with one bounded GET when Content-Range is unavailable", async () => {
  const prefix = "/inspect/cors/";
  const model = glb({ optional: true, pad: MAX_PREFIX * 2 });
  const manifestBody = manifest(
    tile({ refine: "REPLACE", content: { uri: "model.glb" } }),
  );
  const reads: (RequestObservation & { method?: string })[] = [];
  const data = createServer((request, response) => {
    response.setHeader("Access-Control-Allow-Origin", origin);
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === prefix + "tileset.json") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(manifestBody);
      return;
    }
    if (path !== prefix + "model.glb") {
      response.writeHead(404).end();
      return;
    }
    const observation = {
      path,
      method: request.method,
      range: request.headers.range,
      sent: 0,
    };
    reads.push(observation);
    rangeResponse(
      response,
      {
        body: model,
        contentType: "application/octet-stream",
        mode: observation.range ? undefined : "ignores-range",
      },
      observation,
    );
  });
  data.listen(0, "127.0.0.1");
  await once(data, "listening");
  try {
    const address = data.address();
    if (address === null || typeof address === "string")
      throw new Error("CORS fixture could not bind a loopback port");
    const url = "http://127.0.0.1:" + address.port + prefix + "tileset.json";
    const result = await evaluateFixture("inspect", url);
    expect(result.error).toBeUndefined();
    expect(result.report.sampledContents).toHaveLength(1);
    expect(result.report.sampledContents[0].type).toBe("glb");
    expect(result.report.gltfExtensionsUsed).toContain(OPTIONAL_EXTENSION);
    expect(reads).toEqual([
      {
        path: prefix + "model.glb",
        method: "GET",
        range: undefined,
        sent: MAX_PREFIX,
      },
    ]);
  } finally {
    data.closeAllConnections();
    await new Promise<void>((done) => data.close(() => done()));
  }
});

const expectValidationError = async (path: string) => {
  const result = await evaluateFixture("inspect", path);
  expect(result.error).toMatchObject({
    name: "TilesetValidationError",
    validation: true,
    path: expect.any(String),
    reason: expect.any(String),
  });
  return result.error;
};

it("reports malformed and over-budget chunked tileset documents as typed errors", async () => {
  const malformed = "/inspect/invalid/tileset.json";
  const oversized = "/inspect/oversized/tileset.json";
  documentFixture(malformed, "{");
  const valid = manifest(tile());
  documentFixture(
    oversized,
    Buffer.concat([Buffer.from(valid), Buffer.alloc(MAX_DOCUMENT + 1, 0x20)]),
    "chunked",
  );
  const malformedError = await expectValidationError(malformed);
  const oversizedError = await expectValidationError(oversized);
  expect(malformedError.reason).toMatch(/json/i);
  expect(oversizedError.reason).toMatch(/byte|size|limit/i);
});

it("refuses documents exceeding the children, depth, and tile-count limits", async () => {
  const children = "/inspect/limit-children/tileset.json";
  const depth = "/inspect/limit-depth/tileset.json";
  const count = "/inspect/limit-count/tileset.json";
  documentFixture(
    children,
    manifest(tile({ children: Array(4097).fill(tile()) })),
  );
  let branch = tile();
  for (let i = 0; i < 66; i += 1) branch = tile({ children: [branch] });
  documentFixture(depth, manifest(branch));
  const group = tile({ children: Array(1000).fill(tile()) });
  documentFixture(count, manifest(tile({ children: Array(100).fill(group) })));
  expect((await expectValidationError(children)).reason).toMatch(
    /children|4096/i,
  );
  expect((await expectValidationError(depth)).reason).toMatch(/depth|64/i);
  expect((await expectValidationError(count)).reason).toMatch(
    /count|tiles|100.?000/i,
  );
});

it("reports inconsistent partial responses and truncated binary headers as typed errors", async () => {
  const partial = "/inspect/bad-range/";
  const binary = "/inspect/bad-glb/";
  const body = glb({ pad: MAX_PREFIX * 2 });
  documentFixture(
    partial + "tileset.json",
    manifest(tile({ content: { uri: "root.glb" } })),
  );
  contentFixture(partial + "root.glb", body, "invalid-range");
  documentFixture(
    binary + "tileset.json",
    manifest(tile({ content: { uri: "root.glb" } })),
  );
  contentFixture(binary + "root.glb", body.subarray(0, 11));
  expect(
    (await expectValidationError(partial + "tileset.json")).reason,
  ).toMatch(/range|206|offset/i);
  expect((await expectValidationError(binary + "tileset.json")).reason).toMatch(
    /header|truncated|glb|length/i,
  );
});

it("draws and picks a tile with an ignored optional extension and refuses the required form", async () => {
  for (const mode of ["optional", "required"] as const) {
    const prefix = "/render/" + mode;
    documentFixture(
      prefix + "/tileset.json",
      manifest(tile({ refine: "REPLACE", content: { uri: "tile.glb" } })),
    );
    contentFixture(prefix + "/tile.glb", glb({ [mode]: true }));
  }
  const optional = await evaluateFixture("render", "/render/optional");
  expect(optional.error).toBeUndefined();
  expect(optional.pick).toBe("hit");
  expect(optional.rgb[0]).toBeGreaterThan(180);
  expect(optional.rgb[1]).toBeLessThan(75);
  expect(optional.rgb[2]).toBeLessThan(60);
  expect(optional.ignored).toContain(OPTIONAL_EXTENSION);
  expect(optional.sceneIgnored).toEqual(optional.ignored);
  const required = await evaluateFixture("render", "/render/required");
  expect(required.error).toMatchObject({
    name: "TileUnsupportedExtensionError",
    extension: OPTIONAL_EXTENSION,
    unsupportedExtension: true,
  });
});

it("generates a standards-valid positive example", async () => {
  const tileset = join(directory, "tileset.json");
  const reportFile = join(directory, "validator-report.json");
  await Promise.all([
    writeFile(
      tileset,
      manifest(tile({ refine: "REPLACE", content: { uri: "triangle.glb" } })),
    ),
    writeFile(join(directory, "triangle.glb"), glb()),
  ]);
  await promisify(execFile)(
    resolve("node_modules/.bin/3d-tiles-validator"),
    ["--tilesetFile", tileset, "--reportFile", reportFile],
    { cwd: dirname(tileset) },
  );
  const report = JSON.parse(await readFile(reportFile, "utf8"));
  expect(report).toMatchObject({ numErrors: 0 });
});

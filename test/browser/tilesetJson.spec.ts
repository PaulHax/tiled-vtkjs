import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Browser, Page } from "playwright";
import type { TilesetInspection } from "tiled-vtkjs/tiles3d";
import { build } from "vite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import {
  additive,
  broadReplacement,
  broadReplacementFixtures,
  compressed,
  deepExternal,
  external,
  externalCycle,
  groupedReplacement,
  groupedReplacementFixtures,
  legacyContent,
  legacyTileFixtures,
  multiple,
  tilesetBoundaryFixtures,
  tilesetJsonFixtures,
} from "../fixtures/tilesetJson";
import { browserFor, closeBrowsers } from "./browserSession";

type Point = readonly [number, number, number];
type Camera = readonly [number, number];
type FixtureOpen = {
  path: string;
  camera?: Camera;
  placement?: number[];
  errorPx?: number;
};
type Pick = { status: "hit"; scenePoint: Point } | { status: "miss" } | null;
type Sample = { pick: Pick; rgb: number[] };
type Snapshot = {
  samples: Record<string, Sample>;
  history: string[][];
  drawn: string[];
  cacheBytes: number;
  memoryLimited: boolean;
};
type FixturePage = {
  open(options: FixtureOpen): Promise<void>;
  move(camera: Camera): void;
  snapshot(markers: Record<string, Point>, held?: number): Promise<Snapshot>;
  setCacheBytes(bytes: number): void;
  failure(): Promise<never>;
  inspect(path: string): Promise<TilesetInspection>;
  legacyFailure(): Promise<{
    typed: boolean;
    name: string;
    path?: string;
    reason: string;
    center: number[];
  }>;
  reportedFailure(): Promise<{
    typed: boolean;
    name: string;
    feature?: string;
    path?: string;
  }>;
};
type Signal = { promise: Promise<void>; resolve(): void };
type HeldResponse = { requested: Signal; released: Signal };

declare const tilesetJsonFixture: FixturePage;

const near: Camera = [0, 4];
const far: Camera = [0, 30];
const markers = {
  ancestor: additive.ancestor,
  addParent: additive.addParent,
  addLeaf: additive.addLeaf,
  replaceParent: additive.replaceParent,
  replacement: additive.replacement,
};
const black = [0, 0, 0];
const red = [255, 0, 0];
const blue = [0, 0, 255];
const green = [0, 255, 0];
const cyan = [0, 255, 255];
const yellow = [255, 255, 0];
const fullCut = ["root", "root/0", "root/0/0", "root/1/0"];
const fixtures = new Map([
  ...tilesetJsonFixtures(),
  ...legacyTileFixtures(),
  ...tilesetBoundaryFixtures(),
  ...broadReplacementFixtures(),
  ...groupedReplacementFixtures(),
]);
const requested: string[] = [];
const held = new Map<string, HeldResponse>();

function signal(): Signal {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function hold(path: string) {
  const response = { requested: signal(), released: signal() };
  held.set(path, response);
  return response;
}

let scratch: string;
let origin: string;
let server: Server;
let browser: Browser;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "tileset-json-browser-"));
  const vtk = resolve("node_modules/@kitware/vtk.js");
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: scratch,
      target: "esnext",
      lib: {
        entry: resolve("test/browser/tilesetJsonPage.mjs"),
        fileName: "fixture",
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
  const entry = await readFile(join(scratch, "fixture.js"));
  const worker = await readFile(resolve("dist/tiles3dDecodeWorker.classic.js"));
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname + url.search;
    if (path === "/") {
      response
        .writeHead(200, { "Content-Type": "text/html" })
        .end(
          '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0}main{width:160px;height:100px}</style><main></main><script type="module" src="/fixture.js"></script>',
        );
      return;
    }
    if (path === "/fixture.js" || path === "/tiles3d-decode.js") {
      response
        .writeHead(200, { "Content-Type": "text/javascript" })
        .end(path === "/fixture.js" ? entry : worker);
      return;
    }
    requested.push(path);
    const fixture = fixtures.get(path);
    if (!fixture) {
      response.writeHead(404).end();
      return;
    }
    const send = () => {
      if (response.destroyed) return;
      response
        .writeHead(200, {
          "Cache-Control": "no-store",
          "Content-Type":
            fixture.kind === "json"
              ? "application/json"
              : "application/octet-stream",
        })
        .end(fixture.body);
    };
    const gate = held.get(path);
    if (!gate) {
      send();
      return;
    }
    gate.requested.resolve();
    void gate.released.promise.then(send);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Tileset fixtures could not bind a loopback port");
  origin = "http://127.0.0.1:" + address.port;
  browser = await browserFor("software");
});

beforeEach(() => {
  requested.length = 0;
  for (const gate of held.values()) gate.released.resolve();
  held.clear();
});

afterAll(async () => {
  await closeBrowsers();
  for (const gate of held.values()) gate.released.resolve();
  if (server)
    await new Promise<void>((done, fail) =>
      server.close((error) => (error ? fail(error) : done())),
    );
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

const observe = async (
  options: FixtureOpen,
  run: (page: Page) => Promise<void>,
) => {
  const page = await browser.newPage({
    viewport: { width: 160, height: 100 },
    deviceScaleFactor: 1,
  });
  try {
    await page.goto(origin);
    await page.waitForFunction(() => typeof tilesetJsonFixture !== "undefined");
    await page.evaluate((value) => tilesetJsonFixture.open(value), options);
    await run(page);
  } finally {
    await page.close();
  }
};

const snapshot = (page: Page, points: Record<string, Point>, held = 0) =>
  page.evaluate(([p, count]) => tilesetJsonFixture.snapshot(p, count), [
    points,
    held,
  ] as const);
const move = (page: Page, camera: Camera) =>
  page.evaluate((value) => tilesetJsonFixture.move(value), camera);
const sample = (state: Snapshot, name: string) => state.samples[name]!;

function expectMarker(value: Sample, rgb: number[], marker?: Point) {
  expect(value.rgb).toEqual(rgb);
  if (!marker) {
    expect(value.pick?.status).not.toBe("hit");
    return;
  }
  expect(value.pick?.status).toBe("hit");
  if (value.pick?.status !== "hit") throw new Error("Marker was not pickable");
  value.pick.scenePoint.forEach((coordinate, axis) =>
    expect(coordinate).toBeCloseTo(marker[axis]!, 4),
  );
}

it("draws and picks each visible content slot, requesting a culled slot only when revealed", async () => {
  await observe({ path: multiple.url }, async (page) => {
    const initial = await snapshot(page, {
      left: multiple.left,
      right: multiple.right,
    });
    expectMarker(sample(initial, "left"), red, multiple.left);
    expectMarker(sample(initial, "right"), green, multiple.right);
    expect(initial.drawn).toEqual(["root/@content0", "root/@content1"]);
    expect(requested).toContain("/formats/multiple/left?quality=compact");
    expect(requested).toContain("/formats/multiple/right.model");
    expect(requested).not.toContain(multiple.distantUri);

    await move(page, [multiple.distant[0], 4]);
    const revealed = await snapshot(page, { distant: multiple.distant });
    expectMarker(sample(revealed, "distant"), blue, multiple.distant);
    expect(revealed.drawn).toEqual(["root/@content2"]);
    expect(requested.filter((path) => path === multiple.distantUri)).toEqual([
      multiple.distantUri,
    ]);
  });
});

function expectAncestors(history: readonly string[][]) {
  for (const frame of history) {
    if (frame.some((id) => id.startsWith("root/")))
      expect(frame).toContain("root");
    if (frame.includes("root/0/0")) expect(frame).toContain("root/0");
  }
}

function expectFine(state: Snapshot) {
  expect(state.drawn).toEqual(fullCut);
  expectMarker(sample(state, "ancestor"), red, additive.ancestor);
  expectMarker(sample(state, "addParent"), cyan, additive.addParent);
  expectMarker(sample(state, "addLeaf"), green, additive.addLeaf);
  expectMarker(sample(state, "replaceParent"), black);
  expectMarker(sample(state, "replacement"), yellow, additive.replacement);
  expectAncestors(state.history);
}

it("keeps inherited additive ancestors and reaches the same mixed cut from either camera history", async () => {
  const gate = hold(additive.ancestorUri);
  let coldCut: string[] | undefined;
  try {
    await observe({ path: additive.url, camera: near }, async (page) => {
      await Promise.race([
        gate.requested.promise,
        page.evaluate(() => tilesetJsonFixture.failure()),
      ]);
      const waiting = await snapshot(page, markers, 1);
      expect(waiting.drawn).toEqual([]);
      for (const value of Object.values(waiting.samples))
        expectMarker(value, black);
      gate.released.resolve();
      const fine = await snapshot(page, markers);
      expectFine(fine);
      coldCut = fine.drawn;
    });
  } finally {
    gate.released.resolve();
    held.delete(additive.ancestorUri);
  }

  await observe({ path: additive.url, camera: far }, async (page) => {
    const low = await snapshot(page, { ancestor: additive.ancestor });
    expect(low.drawn).toEqual(["root"]);
    expectMarker(sample(low, "ancestor"), red, additive.ancestor);
    await move(page, near);
    const high = await snapshot(page, markers);
    expectFine(high);
    expect(high.drawn).toEqual(coldCut);

    await move(page, far);
    const returningLow = await snapshot(page, { ancestor: additive.ancestor });
    expect(returningLow.drawn).toEqual(low.drawn);
    await move(page, near);
    const returningHigh = await snapshot(page, markers);
    expectFine(returningHigh);
    expect(returningHigh.drawn).toEqual(high.drawn);
  });
});

it("opens an external document only inside its request volume and composes nested placement and error", async () => {
  await observe(
    {
      path: external.url,
      placement: external.placement,
      camera: [-1.5, 4],
      errorPx: 32,
    },
    async (page) => {
      const outside = await snapshot(page, { model: external.marker });
      expectMarker(sample(outside, "model"), black);
      expect(requested).not.toContain(external.documentUri);

      await move(page, [external.marker[0], 4]);
      const inside = await snapshot(page, { model: external.marker });
      expectMarker(sample(inside, "model"), green, external.marker);
      expect(requested.filter((path) => path === external.documentUri)).toEqual(
        [external.documentUri],
      );
      expect(requested.filter((path) => path === external.fineUri)).toEqual([
        external.fineUri,
      ]);
    },
  );
});

it("shortens an additive cut to its drawable ancestor when cache only fits that ancestor", async () => {
  const gate = hold(additive.ancestorUri);
  let limit = 0;
  try {
    await observe({ path: additive.url, camera: far }, async (page) => {
      await Promise.race([
        gate.requested.promise,
        page.evaluate(() => tilesetJsonFixture.failure()),
      ]);
      const beforeContent = await snapshot(
        page,
        { ancestor: additive.ancestor },
        1,
      );
      gate.released.resolve();
      const low = await snapshot(page, { ancestor: additive.ancestor });
      const ancestorBytes = low.cacheBytes - beforeContent.cacheBytes;
      expect(ancestorBytes).toBeGreaterThan(0);
      limit = low.cacheBytes + Math.floor(ancestorBytes / 2);
      await page.evaluate(
        (bytes) => tilesetJsonFixture.setCacheBytes(bytes),
        limit,
      );
      await move(page, near);
      const cold = await snapshot(page, markers);
      expectShortened(cold, limit);
    });
  } finally {
    gate.released.resolve();
    held.delete(additive.ancestorUri);
  }

  await observe({ path: additive.url, camera: near }, async (page) => {
    expectFine(await snapshot(page, markers));
    await page.evaluate(
      (bytes) => tilesetJsonFixture.setCacheBytes(bytes),
      limit,
    );
    const warm = await snapshot(page, markers);
    expectShortened(warm, limit);
  });
});

function expectShortened(state: Snapshot, limit: number) {
  expect(state.memoryLimited).toBe(true);
  expect(state.drawn).toEqual(["root"]);
  expect(state.cacheBytes).toBeLessThanOrEqual(limit);
  expectMarker(sample(state, "ancestor"), red, additive.ancestor);
  for (const name of ["addParent", "addLeaf", "replaceParent", "replacement"])
    expectMarker(sample(state, name), black);
  expectAncestors(state.history);
}

it("draws and picks gzip-wrapped GLB served without Content-Encoding", async () => {
  await observe({ path: compressed.url }, async (page) => {
    const picture = await snapshot(page, { model: compressed.marker });
    expectMarker(sample(picture, "model"), red, compressed.marker);
    expect(requested.filter((path) => path === compressed.content)).toEqual([
      compressed.content,
    ]);
  });
});

it("reports a typed refusal at the nested reference that creates an external cycle", async () => {
  await observe({ path: externalCycle.url }, async (page) => {
    const error = await page.evaluate(() =>
      tilesetJsonFixture.reportedFailure(),
    );
    expect(error).toEqual({
      typed: true,
      name: "TilesetUnsupportedError",
      feature: "external tileset cycle",
      path: "root.children[0].content.uri",
    });
    expect(
      requested.filter((path) => path.startsWith("/formats/cycle/")),
    ).toEqual([externalCycle.url, externalCycle.nested, externalCycle.url]);
  });
});

it("reports a typed refusal when external nesting reaches the depth limit", async () => {
  await observe({ path: deepExternal.url }, async (page) => {
    const error = await page.evaluate(() =>
      tilesetJsonFixture.reportedFailure(),
    );
    expect(error).toEqual({
      typed: true,
      name: "TilesetUnsupportedError",
      feature: "external tileset depth above " + deepExternal.depth,
      path: "root.content.uri",
    });
    const documents = requested.filter((path) =>
      path.startsWith("/formats/depth/"),
    );
    expect(documents).toHaveLength(deepExternal.depth + 2);
    expect(documents.at(-1)).toBe(deepExternal.firstOverLimit);
    expect(documents).not.toContain(deepExternal.next);
  });
});

it("requests the visible external branches of a wide replacement group as the camera moves", async () => {
  const { url, first, panned } = broadReplacement;
  await observe({ path: url }, async (page) => {
    const initial = await snapshot(page, { model: first.marker });
    expectMarker(sample(initial, "model"), green, first.marker);
    expect(requested).toEqual([url, first.document, first.model]);

    await move(page, [panned.marker[0], 4]);
    const next = await snapshot(page, { model: panned.marker });
    expectMarker(sample(next, "model"), blue, panned.marker);
    expect(requested).toEqual([
      url,
      first.document,
      first.model,
      panned.document,
      panned.model,
    ]);
  });
});

it("requests leaves only in the visible contentless replacement group", async () => {
  const { url, first, panned } = groupedReplacement;
  await observe({ path: url }, async (page) => {
    const initial = await snapshot(page, { model: first.marker });
    expectMarker(sample(initial, "model"), green, first.marker);
    expect([...requested].sort()).toEqual([url, ...first.paths].sort());

    await move(page, [panned.center, 4]);
    const next = await snapshot(page, { model: panned.marker });
    expectMarker(sample(next, "model"), blue, panned.marker);
    expect([...requested].sort()).toEqual(
      [url, ...first.paths, ...panned.paths].sort(),
    );
  });
});

it("draws and picks b3dm with binary RTC_CENTER and authored CESIUM_RTC before the up-axis transform", async () => {
  await observe({ path: legacyContent.rtc }, async (page) => {
    const state = await snapshot(page, { marker: legacyContent.rtcHit });
    expectMarker(sample(state, "marker"), red, legacyContent.rtcHit);
    expect(state.drawn).toEqual(["root"]);
  });
});

it("preserves independent origins for nested composite meshes as the camera moves", async () => {
  await observe({ path: legacyContent.composite }, async (page) => {
    const near = await snapshot(page, { marker: legacyContent.near });
    expectMarker(sample(near, "marker"), red, legacyContent.near);
    expect(near.drawn).toEqual(["root"]);

    await move(page, [legacyContent.far[0], 4]);
    const far = await snapshot(page, { marker: legacyContent.far });
    expectMarker(sample(far, "marker"), blue, legacyContent.far);
    expect(far.drawn).toEqual(["root"]);
    expect(requested).toEqual([
      legacyContent.composite,
      "/formats/composite/tile",
    ]);
  });
});

it.each(legacyContent.malformed)(
  "refuses $name at its source path",
  async (fixture) => {
    await observe({ path: fixture.url }, async (page) => {
      const error = await page.evaluate(() =>
        tilesetJsonFixture.legacyFailure(),
      );
      expect(error).toMatchObject({
        typed: true,
        name: fixture.error,
        path: fixture.path,
        center: black,
      });
      expect(error.reason).toMatch(fixture.reason);
    });
  },
);

it.each([
  { url: legacyContent.rtc, kind: "b3dm", rtc: true },
  { url: legacyContent.composite, kind: "cmpt", rtc: false },
])(
  "reports embedded glTF extensions inside $kind",
  async ({ url, kind, rtc }) => {
    await observe({ path: url }, async (page) => {
      const report = await page.evaluate(
        (path) => tilesetJsonFixture.inspect(path),
        url,
      );
      expect(report.sampledContents.map(({ type }) => type)).toEqual([kind]);
      expect(report.gltfExtensionsRequired).toEqual(["KHR_materials_unlit"]);
      if (rtc) expect(report.gltfExtensionsUsed).toContain("CESIUM_RTC");
      expect(report.unsupported).toEqual([]);
    });
  },
);

it("draws four-byte padded producer b3dm", async () => {
  await observe({ path: legacyContent.fourByte }, async (page) => {
    const state = await snapshot(page, { marker: legacyContent.near });
    expectMarker(sample(state, "marker"), green, legacyContent.near);
  });
});

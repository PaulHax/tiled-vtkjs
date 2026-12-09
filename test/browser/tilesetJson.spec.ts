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
  extensionlessRoot,
  fixedSubtree,
  flatBounds,
  roundedRegion,
  failedAdditive,
  groupedReplacement,
  groupedReplacementFixtures,
  legacyContent,
  legacyTileFixtures,
  multiple,
  tilesetBoundaryFixtures,
  tilesetJsonFixtures,
} from "../fixtures/tilesetJson";
import { gaussianGlb } from "../fixtures/gaussianGlb";
import { pointMarkers, pointTilesFixtures } from "../fixtures/pointTiles";
import {
  dracoBatchMetadata,
  dracoBatchMetadataFixtures,
  legacyMetadata,
  legacyMetadataFixtures,
  metadataFixtures,
  tilesetMetadata,
} from "../fixtures/tilesetMetadata";
import { browserFor, closeBrowsers } from "./browserSession";
import { captureWebGpuFramePixels } from "./webgpuFramePixels";

type Point = readonly [number, number, number];
type Camera = readonly [number, number];
type FixtureOpen = {
  path: string;
  camera?: Camera;
  placement?: number[];
  errorPx?: number;
  copc?: boolean;
  calibrated?: boolean;
  pickMetadata?: boolean;
  keepRenderingAfterContentError?: boolean;
};
type Pick = { status: "hit"; scenePoint: Point } | { status: "miss" } | null;
type Sample = { pick: Pick; rgb: number[] };
type Snapshot = {
  samples: Record<string, Sample>;
  history: string[][];
  credits: Array<{ text: string; url?: string }>;
  drawn: string[];
  cacheBytes: number;
  memoryLimited: boolean;
  drawnPoints: number;
  errorCount: number;
};
type FixturePage = {
  open(options: FixtureOpen): Promise<void>;
  move(camera: Camera): void;
  snapshot(
    markers: Record<string, Point>,
    held?: number,
    expectedPoints?: number,
    markerColors?: readonly (readonly [Point, number[]])[],
  ): Promise<Snapshot>;
  setCacheBytes(bytes: number): void;
  setPointBudget(points: number): void;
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
  ...metadataFixtures(),
  ...legacyMetadataFixtures(),
]);
const calibratedTileset = "/calibrated-picks/tileset.json";
fixtures.set(calibratedTileset, {
  kind: "json",
  body: JSON.stringify({
    asset: { version: "1.1" },
    geometricError: 0,
    root: {
      boundingVolume: { sphere: [1, 0, 0, 1] },
      geometricError: 0,
      refine: "REPLACE",
      content: { uri: "red.glb" },
    },
  }),
});
fixtures.set("/calibrated-picks/red.glb", {
  kind: "binary",
  body: Buffer.from(
    gaussianGlb({
      mutate(_document, arrays) {
        const attribute = "KHR_gaussian_splatting:";
        arrays.get("POSITION")!.set([1, 0, 0, 1, 0, 0, 1, 0, 0]);
        arrays.get(attribute + "SCALE")!.fill(0.22);
        arrays.get(attribute + "OPACITY")!.fill(1);
        const colors = arrays.get(attribute + "SH_DEGREE_0_COEF_0")!;
        for (let i = 0; i < colors.length; i++) {
          colors[i] = ((i % 3 === 0 ? 1 : 0) - 0.5) / 0.2820947917738781;
        }
      },
    }),
  ),
});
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
  for (const [path, fixture] of [
    ...(await pointTilesFixtures()),
    ...(await dracoBatchMetadataFixtures()),
  ])
    fixtures.set(path, fixture);
  const dracoLibraries = new Map<string, Buffer>();
  for (const file of ["draco_wasm_wrapper.js", "draco_decoder.wasm"]) {
    dracoLibraries.set(
      "/tiles3d-codecs/" + file,
      await readFile(resolve("node_modules/@loaders.gl/draco/dist/libs", file)),
    );
  }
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
    const draco = dracoLibraries.get(path);
    if (draco) {
      requested.push(path);
      response
        .writeHead(200, {
          "Content-Type": path.endsWith(".wasm")
            ? "application/wasm"
            : "text/javascript",
        })
        .end(draco);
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

it("picks drawn points and splats through a warped camera before and after resize", async () => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 240 },
    deviceScaleFactor: 1,
  });
  try {
    const initial = [
      { x: 90, y: 42 },
      { x: 128, y: 42 },
    ] as const;
    const resized = [
      { x: 108, y: 50 },
      { x: 153, y: 50 },
    ] as const;
    const frames = await captureWebGpuFramePixels(page, [
      ...initial,
      ...resized,
    ]);
    await page.goto(origin);
    await page.waitForFunction(() => typeof tilesetJsonFixture !== "undefined");
    await page.evaluate(
      (path) =>
        tilesetJsonFixture.open({
          path,
          calibrated: true,
          copc: true,
        }),
      calibratedTileset,
    );
    await frames.waitFor([green, red, undefined, undefined]);

    const checkPick = async (
      position: { x: number; y: number },
      kind: "point" | "splat",
      centerX: number,
    ) => {
      await page.locator("canvas").click({ position });
      const result = JSON.parse(
        (await page.locator("[data-calibrated-pick]").textContent()) ?? "null",
      ) as Partial<
        Record<"point" | "splat", { scenePoint: Point; distancePx: number }>
      >;
      const hit = result[kind];
      expect.soft(hit, "a pick at the visible " + kind).toBeDefined();
      if (hit) {
        expect
          .soft(hit.distancePx, "pick aligns with the visible " + kind)
          .toBeLessThan(2);
        expect.soft(hit.scenePoint[0]).toBeCloseTo(centerX, 1);
      }
    };
    await checkPick(initial[0], "point", -1);
    await checkPick(initial[1], "splat", 1);

    await page.getByRole("button", { name: "Resize calibrated view" }).click();
    await page
      .locator("[data-calibrated-frame]")
      .filter({ hasText: "192 x 120" })
      .waitFor();
    expect
      .soft((await frames.read()).at(-1)?.pixels.slice(2))
      .toEqual([green, red]);
    await checkPick(resized[0], "point", -1);
    await checkPick(resized[1], "splat", 1);
  } finally {
    await page.close();
  }
});

it.each(["missing", "transparent"] as const)(
  "draws additive descendants after a permanently %s ancestor fails",
  async (fixture) => {
    await observe(
      {
        path: failedAdditive[fixture],
        keepRenderingAfterContentError: true,
      },
      async (page) => {
        const failure = await page.evaluate(() =>
          tilesetJsonFixture.reportedFailure(),
        );
        expect(failure.name).toBe(
          fixture === "missing"
            ? "TileResponseError"
            : "TilesetUnsupportedError",
        );
        const state = await snapshot(page, { child: failedAdditive.marker });
        expect(state.errorCount).toBe(1);
        expectMarker(sample(state, "child"), green, failedAdditive.marker);
      },
    );
  },
);

it("requests an extensionless root at the supplied URL", async () => {
  await observe({ path: extensionlessRoot.url }, async (page) => {
    const rendered = await snapshot(page, { marker: extensionlessRoot.marker });
    expect(requested[0]).toBe(extensionlessRoot.url);
    expectMarker(sample(rendered, "marker"), green, extensionlessRoot.marker);
  });
});

it("draws implicit content from a fixed URI for a single subtree", async () => {
  await observe({ path: fixedSubtree.url }, async (page) => {
    const state = await snapshot(page, { marker: fixedSubtree.marker });
    expectMarker(sample(state, "marker"), green, fixedSubtree.marker);
    expect(
      requested.filter((path) => path === fixedSubtree.subtree),
    ).toHaveLength(1);
  });
});

it("requires subtree coordinates when another subtree level is available", async () => {
  await observe({ path: fixedSubtree.tooManyLevels }, async (page) => {
    const error = await page.evaluate(() =>
      tilesetJsonFixture.reportedFailure(),
    );
    expect(error).toMatchObject({
      typed: true,
      name: "TilesetValidationError",
      path: "root.implicitTiling.subtrees.uri",
    });
    expect(requested).not.toContain(fixedSubtree.subtree);
  });
});

it("draws and picks a tile whose region rounds past the angle limits", async () => {
  await observe({ path: roundedRegion.url }, async (page) => {
    const rendered = await snapshot(page, { marker: roundedRegion.marker });
    expectMarker(sample(rendered, "marker"), green, roundedRegion.marker);
  });
});

it("draws and picks a tile with a flat bounding box", async () => {
  await observe({ path: flatBounds.url }, async (page) => {
    const rendered = await snapshot(page, { marker: flatBounds.marker });
    expectMarker(sample(rendered, "marker"), green, flatBounds.marker);
  });
});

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

const pointSnapshot = (
  page: Page,
  points: Record<string, Point>,
  count: number,
  color?: readonly (readonly [Point, number[]])[],
  held = 0,
) =>
  page.evaluate(
    ({ points, count, color, held }) =>
      tilesetJsonFixture.snapshot(points, held, count, color),
    { points, count, color, held },
  );

it("renders and picks PNTS encodings and indexed quantized meshopt POINTS", async () => {
  await observe({ path: "/point-layout/tileset.json" }, async (page) => {
    const colors = {
      float: red,
      quantized: green,
      constant: blue,
      draco: yellow,
      gltf: [255, 0, 255],
    };
    const value = await pointSnapshot(
      page,
      pointMarkers,
      5,
      Object.entries(colors).map(([name, color]) => [
        pointMarkers[name as keyof typeof pointMarkers],
        color,
      ]),
    );
    for (const [name, color] of Object.entries(colors)) {
      const sample = value.samples[name]!;
      expect(sample.rgb).toEqual(color);
      expect(sample.pick?.status).toBe("hit");
      if (sample.pick?.status !== "hit") throw new Error("Missing point pick");
      const position = pointMarkers[name as keyof typeof pointMarkers];
      for (const [axis, coordinate] of position.entries())
        expect(sample.pick.scenePoint[axis]).toBeCloseTo(coordinate, 4);
    }
  });
});

it("keeps the coarse PNTS point while additive glTF loads and shares the COPC point budget", async () => {
  const fine = hold("/point-add/near.glb");
  await observe(
    { path: "/point-add/tileset.json", copc: true },
    async (page) => {
      const markers = {
        coarse: pointMarkers.float,
        fine: pointMarkers.gltf,
        copc: [0, 0.8, 0],
      } as const;
      await fine.requested.promise;
      const coarse = await pointSnapshot(
        page,
        markers,
        1,
        [[pointMarkers.float, red]],
        1,
      );
      expect(coarse.samples.coarse?.rgb).toEqual(red);
      expect(coarse.samples.fine?.rgb).toEqual(black);
      fine.released.resolve();
      const detailed = await pointSnapshot(page, markers, 2, [
        [pointMarkers.gltf, [255, 0, 255]],
      ]);
      expect(detailed.samples.coarse?.rgb).toEqual(red);
      expect(detailed.samples.copc?.rgb).toEqual(cyan);
      await page.evaluate(() => tilesetJsonFixture.setPointBudget(2));
      const limited = await pointSnapshot(page, markers, 1, [
        [pointMarkers.gltf, black],
      ]);
      expect(limited.samples.coarse?.rgb).toEqual(red);
      expect(limited.samples.copc?.rgb).toEqual(cyan);
    },
  );
});

it.each([
  ["/point-alpha/tileset.json", "root.content.uri.RGBA"],
  [
    "/point-alpha/meshopt.json",
    "root.content.uri.gltf.meshes[0].primitives[0]",
  ],
])(
  "reports prepared point alpha with its typed source path for %s",
  async (path, featurePath) => {
    await observe({ path }, async (page) => {
      const failure = await page.evaluate(() =>
        tilesetJsonFixture.reportedFailure(),
      );
      expect(failure).toEqual({
        typed: true,
        name: "TilesetUnsupportedError",
        feature: "prepared point alpha",
        path: featurePath,
      });
    });
  },
);

it("rejects a mismatched Draco point count before loading a codec", async () => {
  await observe({ path: "/point-count/tileset.json" }, async (page) => {
    const failure = await page.evaluate(() =>
      tilesetJsonFixture.reportedFailure(),
    );
    expect(failure).toMatchObject({
      typed: true,
      name: "TilesetValidationError",
      path: "root.content.uri.extensions.3DTILES_draco_point_compression",
    });
    expect(
      requested.filter((path) => path.startsWith("/tiles3d-codecs/")),
    ).toEqual([]);
  });
});

it("renders nested composite PNTS with isolated byte spans", async () => {
  await observe({ path: "/point-composite/tileset.json" }, async (page) => {
    const points = {
      float: pointMarkers.float,
      quantized: pointMarkers.quantized,
    };
    const image = await pointSnapshot(page, points, 2, [
      [pointMarkers.float, red],
      [pointMarkers.quantized, green],
    ]);
    expect(image.samples.float?.rgb).toEqual(red);
    expect(image.samples.quantized?.rgb).toEqual(green);
    expect(image.samples.float?.pick?.status).toBe("hit");
    expect(image.samples.quantized?.pick?.status).toBe("hit");
    const report = await page.evaluate(() =>
      tilesetJsonFixture.inspect("/point-composite/tileset.json"),
    );
    expect(report.sampledContents.map(({ type }) => type)).toEqual(["cmpt"]);
    expect(report.unsupported).toEqual([]);
  });
});

it("keeps the admitted coarse point when cache cannot hold a second point page", async () => {
  const fine = hold("/point-add/near.glb");
  await observe({ path: "/point-add/tileset.json" }, async (page) => {
    const { float, gltf } = pointMarkers;
    const markers = { float, gltf };
    await fine.requested.promise;
    const initial = await pointSnapshot(page, markers, 1, [[float, red]], 1);
    fine.released.resolve();
    await pointSnapshot(page, markers, 2, [
      [float, red],
      [gltf, [255, 0, 255]],
    ]);
    await page.evaluate(
      (bytes) => tilesetJsonFixture.setCacheBytes(bytes),
      initial.cacheBytes + 256,
    );
    const pressured = await pointSnapshot(page, markers, 1, [
      [float, red],
      [gltf, black],
    ]);
    expect(pressured.memoryLimited).toBe(true);
    expect(pressured.samples.float?.rgb).toEqual(red);
    expect(pressured.samples.gltf?.rgb).toEqual(black);
  });
});

it("reports an out-of-bounds composite PNTS feature with its typed nested path", async () => {
  await observe({ path: "/point-composite/bad.json" }, async (page) => {
    const failure = await page.evaluate(() =>
      tilesetJsonFixture.reportedFailure(),
    );
    expect(failure).toEqual({
      typed: true,
      name: "TilesetValidationError",
      path: "root.content.uri.contents[0].POSITION",
      reason: "attribute range lies outside the PNTS feature binary",
    });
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

it.each([
  { label: "unpadded b3dm", path: legacyContent.unpadded },
  { label: "b3dm without a feature table", path: legacyContent.noFeatureBytes },
  {
    label: "b3dm with an empty feature table",
    path: legacyContent.emptyFeature,
  },
  {
    label: "composite with an unpadded child",
    path: legacyContent.unpaddedComposite,
  },
])("draws $label from an older exporter", async ({ path }) => {
  await observe({ path }, async (page) => {
    const markers = {
      left: legacyContent.near,
      right: legacyContent.unpaddedSibling,
    };
    const state = await snapshot(page, markers);
    expectMarker(sample(state, "left"), green, markers.left);
    if (path === legacyContent.unpaddedComposite)
      expectMarker(sample(state, "right"), blue, markers.right);
  });
});

it("adds feature properties to the same painted pick only when requested", async () => {
  const markers = { building: tilesetMetadata.marker };
  await observe({ path: tilesetMetadata.url }, async (page) => {
    const state = await snapshot(page, markers);
    expectMarker(sample(state, "building"), red, markers.building);
    expect(sample(state, "building").pick).not.toHaveProperty("feature");
    expect(state.credits).toEqual(
      expect.arrayContaining([
        { text: "Mesh survey" },
        { text: "City data" },
        { text: "Planning office", url: "https://example.test/maps" },
        { text: "Local archive" },
      ]),
    );
    expect(requested).not.toContain(tilesetMetadata.schema);
  });
  await observe(
    { path: tilesetMetadata.url, pickMetadata: true },
    async (page) => {
      const state = await snapshot(page, markers);
      expectMarker(sample(state, "building"), red, markers.building);
      expect(sample(state, "building").pick).not.toHaveProperty(
        "feature.properties.unlistedUse",
      );
      expect(sample(state, "building").pick).not.toHaveProperty(
        "feature.properties.potentialUses",
      );
      expect(sample(state, "building").pick).toHaveProperty("feature", {
        id: 1,
        properties: {
          name: "courthouse",
          floors: 12,
          visible: true,
          parcels: [9, 12],
          height: 20,
          use: "housing",
          region: "historic",
        },
      });
      expect(
        requested.filter((path) => path === tilesetMetadata.schema),
      ).toHaveLength(1);
    },
  );
});

it.each(["mesh", "point"] as const)(
  "returns JSON and binary legacy properties for the visible %s",
  async (kind) => {
    await observe(
      { path: legacyMetadata[kind], pickMetadata: true },
      async (page) => {
        const markers = { building: legacyMetadata.marker };
        const state =
          kind === "point"
            ? await pointSnapshot(page, markers, 1)
            : await snapshot(page, markers);
        expect(sample(state, "building").rgb).toEqual(red);
        expect(sample(state, "building").pick).toMatchObject({
          status: "hit",
          feature: { id: 1, properties: { family: "warehouse", address: 37 } },
        });
      },
    );
  },
);

it.each(["mesh", "point"] as const)(
  "draws legacy %s geometry and reports unsupported batch hierarchy metadata",
  async (kind) => {
    await observe(
      {
        path: legacyMetadata[
          kind === "point" ? "pointHierarchy" : "meshHierarchy"
        ],
        pickMetadata: true,
        keepRenderingAfterContentError: true,
      },
      async (page) => {
        const error = await page.evaluate(() =>
          tilesetJsonFixture.reportedFailure(),
        );
        expect(error).toMatchObject({
          typed: true,
          name: "TilesetUnsupportedError",
          feature: "3DTILES_batch_table_hierarchy",
          path: expect.stringContaining(
            ".batchTable.extensions.3DTILES_batch_table_hierarchy",
          ),
        });
        const markers = { building: legacyMetadata.marker };
        const state =
          kind === "point"
            ? await pointSnapshot(page, markers, 1)
            : await snapshot(page, markers);
        expect(state.errorCount).toBe(1);
        expect(sample(state, "building").rgb).toEqual(red);
        expect(sample(state, "building").pick).toMatchObject({
          status: "hit",
          feature: { id: 1, properties: { family: "warehouse", address: 37 } },
        });
      },
    );
  },
);

it("picks the authored batch names from Draco-compressed b3dm", async () => {
  const { url, markers, names } = dracoBatchMetadata;
  for (const pickMetadata of [false, true]) {
    await observe({ path: url, pickMetadata }, async (page) => {
      const state = await snapshot(page, markers);
      for (const [id, [key, marker]] of Object.entries(markers).entries()) {
        const value = sample(state, key);
        expectMarker(value, red, marker);
        if (pickMetadata)
          expect(value.pick).toHaveProperty("feature", {
            id,
            properties: { name: names[id] },
          });
        else expect(value.pick).not.toHaveProperty("feature");
      }
    });
  }
});

it("refuses an ambiguous Draco-compressed b3dm batch identifier", async () => {
  await observe(
    { path: dracoBatchMetadata.ambiguous, pickMetadata: true },
    async (page) => {
      const outcome = await page.evaluate((markers) => {
        const rejected = tilesetJsonFixture
          .reportedFailure()
          .then((error) => ({ error }));
        const rendered = tilesetJsonFixture.snapshot(markers).then(
          () => ({ painted: true }),
          () => rejected,
        );
        return Promise.race([rejected, rendered]);
      }, dracoBatchMetadata.markers);
      expect(outcome).toMatchObject({
        error: {
          typed: true,
          name: "TilesetValidationError",
          path: "root.content.uri.gltf._BATCHID",
        },
      });
    },
  );
});

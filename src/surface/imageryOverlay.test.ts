import { expect, it } from "vitest";

import { createResourcePipeline } from "../core/stream/resourcePipeline";
import type { TileDemand } from "../core/stream/tileData";
import { keyAtZoom, tileKey, type TileId } from "../core/webMercator";
import type { GeneratedImagerySource } from "./imagery";
import { createDerivedOverlay } from "./imageryOverlay";
import {
  createOverlayPyramid,
  partialRegions,
  requestedTiles,
} from "./overlayPyramid";

type Data = { readonly key: string };

const pendingResult = () => {
  let fulfill!: () => void;
  const promise = new Promise<void>((finished) => {
    fulfill = finished;
  });
  return { promise, resolve: fulfill };
};
type PendingResult = ReturnType<typeof pendingResult>;

/** Use zoom zero below one pixel and zoom one otherwise. */
const testHarness = (
  config: { readonly cacheBytes?: number; readonly decodeSlots?: number } = {},
) => {
  const assets = createResourcePipeline(
    config.cacheBytes ?? 1 << 20,
    () => {},
    (config.decodeSlots ?? 8) + 1,
  );
  const startTime: string[] = [];
  const requestStarts = new Map<string, PendingResult>();
  const pendingResponses = new Map<string, PendingResult>();
  const disposed: string[] = [];
  const painted: string[] = [];
  const visibleFrame = { size: 3 };
  let change = pendingResult();
  const requestGate = (map: Map<string, PendingResult>, key: string) => {
    let sample = map.get(key);
    if (!sample) map.set(key, (sample = pendingResult()));
    return sample;
  };
  const fixtureSource: GeneratedImagerySource<Data> = {
    kind: "generated",
    tileSize: 4,
    maxZoom: 8,
    maximumTiles: 64,
    dataTile: (mapTile, dimension) => keyAtZoom(mapTile, dimension < 1 ? 0 : 1),
    request: (mapTile) => ({
      lane: "decode",
      async run() {
        const keyName = tileKey(mapTile);
        startTime.push(keyName);
        requestGate(requestStarts, keyName).resolve();
        await requestGate(pendingResponses, keyName).promise;
        return { value: { key: keyName } };
      },
    }),
    byteLength: () => 10,
    image(mapTile, testData, dimension) {
      painted.push(tileKey(mapTile) + "@" + dimension);
      return { tile: mapTile, size: 4, painted: testData };
    },
    painter: () => {
      throw new Error("Overlay test must not invoke the painter");
    },
  };
  const overlayLayer = createDerivedOverlay(
    fixtureSource,
    {
      resources: assets,
      onError: (cause) => {
        throw cause;
      },
      change: () => change.resolve(),
    },
    (testData) => disposed.push(testData.key),
    () => visibleFrame.size,
  );
  return {
    resources: assets,
    overlay: overlayLayer,
    shown: visibleFrame,
    started: startTime,
    released: disposed,
    painted,
    whenStarted: (key: string) => requestGate(requestStarts, key).promise,
    async respond(keyName: string) {
      change = pendingResult();
      requestGate(pendingResponses, keyName).resolve();
      await change.promise;
    },
  };
};

const tileDemand = (
  items: readonly (readonly [TileId, number, number])[],
): Map<string, TileDemand> =>
  new Map(
    items.map(([mapTile, priority, depth]) => [
      tileKey(mapTile),
      { priority, depth },
    ]),
  );

it("caches distinct images backed by a single request", async () => {
  const { overlay: overlayLayer, started, painted, respond } = testHarness();
  const drawTiles = [
    { z: 3, x: 0, y: 0 },
    { z: 3, x: 1, y: 0 },
    { z: 3, x: 3, y: 3 },
    { z: 2, x: 1, y: 1 },
  ];
  overlayLayer.update(tileDemand(drawTiles.map((tile) => [tile, 0.5, tile.z])));
  for (const mapTile of drawTiles) {
    expect(overlayLayer.state(tileKey(mapTile))).toBe("loading");
    expect(overlayLayer.get(tileKey(mapTile))).toBeUndefined();
  }
  expect(overlayLayer.pending).toBe(1);

  await respond("1/0/0");
  expect(started).toEqual(["1/0/0"]);
  expect(overlayLayer.pending).toBe(0);
  const firstItem = overlayLayer.get("3/0/0");
  const nextValue = overlayLayer.get("3/1/0");
  expect(firstItem).toMatchObject({ tile: drawTiles[0], size: 4 });
  expect(firstItem?.painted).toEqual({ key: "1/0/0" });
  expect(nextValue?.painted).toBe(firstItem?.painted);
  expect(nextValue).not.toBe(firstItem);
  expect(overlayLayer.get("3/0/0")).toBe(firstItem);
  expect(overlayLayer.state("3/3/3")).toBe("ready");
  expect(overlayLayer.state("1/1/1")).toBe("unloaded");
  expect(overlayLayer.get("2/2/0")).toBeUndefined();
  expect(painted).toEqual(["3/0/0@3", "3/1/0@3"]);
  expect(new Set(overlayLayer.values())).toEqual(
    new Set([firstItem, nextValue]),
  );
});

it("repaints once per resize", async () => {
  const {
    overlay: overlayLayer,
    painted,
    respond,
    shown: visibleFrame,
  } = testHarness();
  overlayLayer.update(tileDemand([[{ z: 3, x: 0, y: 0 }, 0.5, 3]]));
  await respond("1/0/0");
  const initial = overlayLayer.get("3/0/0");
  visibleFrame.size = 1.5;
  const updated = overlayLayer.get("3/0/0");
  expect(updated).not.toBe(initial);
  expect(overlayLayer.get("3/0/0")).toBe(updated);
  expect(painted).toEqual(["3/0/0@3", "3/0/0@1.5"]);
  expect([...overlayLayer.values()]).toEqual([updated]);
});

it("keeps the old image until resized data arrives", async () => {
  const { overlay: overlayLayer, respond, shown: visibleFrame } = testHarness();
  const mapTile = { z: 3, x: 0, y: 0 };
  overlayLayer.update(tileDemand([[mapTile, 0.5, 3]]));
  await respond("1/0/0");
  const initial = overlayLayer.get("3/0/0");
  overlayLayer.update(new Map());
  visibleFrame.size = 0.5;
  expect(overlayLayer.state("3/0/0")).toBe("unloaded");
  expect(overlayLayer.get("3/0/0")).toBe(initial);
  overlayLayer.update(tileDemand([[mapTile, 0.5, 3]]));
  expect(overlayLayer.get("3/0/0")).toBe(initial);
  await respond("0/0/0");
  const updated = overlayLayer.get("3/0/0");
  expect(updated).not.toBe(initial);
  expect(updated?.painted).toEqual({ key: "0/0/0" });
});

it("promotes shared requests to the highest consumer priority", async () => {
  const {
    overlay: overlayLayer,
    started,
    whenStarted,
    respond: sendReply,
  } = testHarness({
    decodeSlots: 1,
  });
  const obstacle = { z: 2, x: 3, y: 3 };
  overlayLayer.update(tileDemand([[obstacle, 1, 2]]));
  await whenStarted("1/1/1");
  overlayLayer.update(
    tileDemand([
      [obstacle, 1, 2],
      [{ z: 3, x: 0, y: 0 }, 0.1, 3],
      [{ z: 3, x: 4, y: 0 }, 0.5, 4],
      [{ z: 3, x: 1, y: 1 }, 0.9, 5],
    ]),
  );
  await sendReply("1/1/1");
  await whenStarted("1/0/0");
  expect(started).toEqual(["1/1/1", "1/0/0"]);
  await sendReply("1/0/0");
  await sendReply("1/1/0");
  expect(started).toEqual(["1/1/1", "1/0/0", "1/1/0"]);
});

it("evicts deeper tiles before shared data needed at a shallower level", async () => {
  const {
    resources: assets,
    overlay: overlayLayer,
    released: disposed,
    respond: sendReply,
  } = testHarness({
    cacheBytes: 25,
  });
  overlayLayer.update(
    tileDemand([
      [{ z: 2, x: 3, y: 3 }, 0.5, 1],
      [{ z: 3, x: 0, y: 0 }, 0.5, 3],
      [{ z: 3, x: 1, y: 1 }, 0.5, 5],
      [{ z: 3, x: 4, y: 0 }, 0.5, 4],
    ]),
  );
  await sendReply("1/1/1");
  await sendReply("1/0/0");
  await sendReply("1/1/0");
  const evicted = overlayLayer.get("3/4/0");
  assets.beginFrame(10, 0);
  assets.endFrame();
  expect(disposed).toEqual(["1/1/0"]);
  expect(overlayLayer.get("3/4/0")).toBeUndefined();
  expect(overlayLayer.state("3/4/0")).toBe("unloaded");
  expect([...overlayLayer.values()]).not.toContain(evicted);
  expect(overlayLayer.get("3/0/0")?.painted).toEqual({ key: "1/0/0" });
});

it("pins shared data while any render tile needs it", async () => {
  const {
    resources: assets,
    overlay: overlayLayer,
    released: disposed,
    respond,
  } = testHarness({
    cacheBytes: 15,
  });
  overlayLayer.update(
    tileDemand([
      [{ z: 3, x: 0, y: 0 }, 0.5, 3],
      [{ z: 3, x: 4, y: 0 }, 0.5, 3],
    ]),
  );
  await respond("1/0/0");
  await respond("1/1/0");
  const retained = overlayLayer.get("3/1/1");
  assets.beginFrame(10, 0);
  overlayLayer.use("3/1/1");
  assets.endFrame();
  expect(disposed).toEqual(["1/1/0"]);
  expect(overlayLayer.get("3/1/1")).toBe(retained);
});

it("releases every tile when the overlay closes", async () => {
  const { overlay: overlayLayer, released: disposed, respond } = testHarness();
  overlayLayer.update(
    tileDemand([
      [{ z: 3, x: 0, y: 0 }, 0.5, 3],
      [{ z: 3, x: 4, y: 0 }, 0.5, 3],
    ]),
  );
  await respond("1/0/0");
  await respond("1/1/0");
  overlayLayer.dispose();
  expect(disposed.sort()).toEqual(["1/0/0", "1/1/0"]);
});

it("draws the last loaded layer through successive replacements", async () => {
  const tile = { x: 0, y: 0, z: 0 };
  const resources = createResourcePipeline(1024, () => {}, 2);
  const layer = (color: string) => ({
    tiles: { maxZoom: 0, maximumTiles: 1, covers: () => true },
    open: requestedTiles<{ tile: TileId; color: string }>(
      () => ({ lane: "decode", run: () => ({ value: { tile, color } }) }),
      () => 4,
    ),
  });
  let published = pendingResult();
  const pyramid = createOverlayPyramid(
    {
      resources,
      change: () => published.resolve(),
      onError: (error) => {
        throw error;
      },
    },
    layer("red"),
  );
  const draw = () => pyramid.update([{ tile, request: true }], false);
  draw();
  await published.promise;
  expect(draw()).toEqual([{ tile, color: "red" }]);
  published = pendingResult();
  pyramid.replace(layer("green"));
  pyramid.replace(layer("blue"));
  expect(draw()).toEqual([{ tile, color: "red" }]);
  await published.promise;
  expect(draw()).toEqual([{ tile, color: "blue" }]);
  pyramid.dispose();
  resources.dispose();
});

it("keeps only the displayed tiles during a layer switch", () => {
  const resources = createResourcePipeline(1024, () => {}, 2);
  const shown = { tile: { x: 0, y: 0, z: 1 } };
  const hidden = { tile: { x: 1, y: 0, z: 1 } };
  const layer = (images: (typeof shown)[]) => ({
    tiles: { minZoom: 1, maxZoom: 1, maximumTiles: 2, covers: () => true },
    open: () => ({
      get: (key: string) => images.find((image) => tileKey(image.tile) === key),
      state: () => (images.length ? ("ready" as const) : ("loading" as const)),
      values: () => images,
      use() {},
      update() {},
      dispose() {},
      pending: 0,
    }),
  });
  const pyramid = createOverlayPyramid(
    {
      resources,
      change() {},
      onError(error) {
        throw error;
      },
    },
    layer([shown, hidden]),
  );
  const draw = () =>
    pyramid.update([{ tile: shown.tile, request: true }], false);
  expect(draw()).toEqual([shown]);
  pyramid.replace(layer([]));
  expect(draw()).toEqual([shown]);
  pyramid.dispose();
  resources.dispose();
});

it("loads a visible replacement before a preview over existing coverage", async () => {
  const resources = createResourcePipeline(1 << 20, () => {}, 2);
  const started: string[] = [];
  const changed = pendingResult();
  const firstLocal = pendingResult();
  const layer = createOverlayPyramid(
    {
      resources,
      change: changed.resolve,
      onError: (error) => {
        throw error;
      },
    },
    {
      tiles: {
        minZoom: 2,
        maxZoom: 15,
        maximumTiles: 128,
        preview: true,
        covers: () => true,
      },
      open: requestedTiles<{ tile: TileId }>(
        (key, tile) => ({
          lane: "decode",
          run() {
            started.push(key);
            if (tile.z > 2) firstLocal.resolve();
            return { value: { tile } };
          },
        }),
        () => 4,
      ),
    },
  );
  try {
    layer.update([{ tile: { z: 2, x: 0, y: 0 }, request: true }], false);
    await changed.promise;
    const block = Array.from({ length: 8 }, (_, i) => ({
      tile: { z: 15, x: i % 4, y: Math.floor(i / 4) },
      weight: 0.9,
      request: true,
    }));
    const replacement = { z: 15, x: 32, y: 32 };
    layer.update(
      [
        ...block,
        { tile: replacement, blocked: true, weight: 0.1, request: true },
      ],
      false,
    );
    await firstLocal.promise;
    expect(started[1]).toBe(tileKey(replacement));
  } finally {
    layer.dispose();
    resources.dispose();
  }
});

it("keeps the same imagery detail while a neighboring patch waits for replacement", async () => {
  const resources = createResourcePipeline(1 << 20, () => {}, 2);
  const parent = { z: 8, x: 40, y: 98 };
  const fine = { z: 9, x: 80, y: 196 };
  const neighbor = { z: 9, x: 81, y: 196 };
  let published = pendingResult();
  const layer = createOverlayPyramid(
    {
      resources,
      change: () => published.resolve(),
      onError: (error) => {
        throw error;
      },
    },
    {
      tiles: { minZoom: 8, maxZoom: 9, maximumTiles: 2, covers: () => true },
      open: requestedTiles<{ tile: TileId }>(
        (_, tile) => ({ lane: "decode", run: () => ({ value: { tile } }) }),
        () => 4,
      ),
    },
  );
  const compact = () => [{ tile: parent, request: true }];
  const patches = [
    { tile: fine, request: true },
    { tile: neighbor, request: true, blocked: true },
  ];
  try {
    for (const tile of [parent, fine]) {
      published = pendingResult();
      layer.update([{ tile, request: true }], false);
      await published.promise;
    }
    published = pendingResult();
    for (const widening of [false, true, false]) {
      const images = layer.update(patches, widening, undefined, compact);
      expect(images.map(({ tile }) => tile)).toEqual([parent]);
      if (widening) await published.promise;
    }
    expect(
      layer.update([{ tile: neighbor, request: true }], false),
    ).toContainEqual({ tile: neighbor });
  } finally {
    layer.dispose();
    resources.dispose();
  }
});

it("keeps the imagery budget during partial terrain traversal without losing newly exposed imagery", () => {
  const parent = { z: 8, x: 40, y: 98 };
  const fine = { z: 9, x: 80, y: 196 };
  const neighbor = { z: 9, x: 81, y: 196 };
  const exposed = { z: 8, x: 41, y: 98 };
  const cached = new Map(
    [parent, neighbor, exposed].map((tile) => [tileKey(tile), { tile }]),
  );
  const layer = createOverlayPyramid(
    {
      resources: createResourcePipeline(1 << 20, () => {}, 2),
      change: () => {},
      onError: (error) => {
        throw error;
      },
    },
    {
      tiles: { minZoom: 8, maxZoom: 10, maximumTiles: 2, covers: () => true },
      open: () => ({
        get: (key) => cached.get(key),
        state: (key) => (cached.has(key) ? "ready" : "loading"),
        use() {},
        update() {},
        values: () => cached.values(),
        pending: 1,
        dispose() {},
      }),
    },
  );
  const children = Array.from({ length: 4 }, (_, i) => ({
    z: 10,
    x: 162 + (i % 2),
    y: 392 + (i >> 1),
  }));
  const check = (previous: TileId[], next: TileId[]) => {
    const full = [fine, ...previous].map((tile) => ({ tile, request: true }));
    const targets = new Map(
      full.map((region) => [tileKey(region.tile), region]),
    );
    const draped = [fine, ...next, exposed].map((tile) => ({
      patch: tile,
      tile,
      request: false,
    }));
    expect(layer.update(full, false)).toEqual([{ tile: parent }]);
    expect(layer.update(partialRegions(draped, targets, 10), false)).toEqual([
      { tile: parent },
      { tile: exposed },
    ]);
    expect(layer.update(full, false)).toEqual([{ tile: parent }]);
  };
  check([neighbor], children);
  check(children, [neighbor]);
  check(children.slice(0, 2), [neighbor]);
  check(children.slice(0, 2), children);
  // A held cache-only image can be the sole detail over a pending replacement.
  const held = [
    { tile: fine, request: true },
    { tile: children[0]!, request: true },
    { tile: neighbor, request: false },
  ];
  const retained = partialRegions(
    [],
    new Map(held.map((region) => [tileKey(region.tile), region])),
    10,
  );
  for (const areas of [held, retained, held])
    expect(layer.update(areas, false)).toEqual([
      { tile: parent },
      { tile: neighbor },
    ]);
  const sibling = children[2]!;
  cached.set(tileKey(sibling), { tile: sibling });
  const previous = [fine, children[0]!].map((tile) => ({
    tile,
    request: true,
  }));
  const partial = partialRegions(
    [{ patch: sibling, tile: sibling, request: false }],
    new Map(previous.map((region) => [tileKey(region.tile), region])),
    10,
  );
  expect(layer.update(partial, false)).toEqual([
    { tile: parent },
    { tile: sibling },
  ]);

  // A cache lookup for a parent does not guarantee coverage of its children.
  cached.delete(tileKey(parent));
  const missingParent = [
    { tile: fine, request: true },
    { tile: parent, request: false },
  ];
  const uncovered = partialRegions(
    [{ patch: neighbor, tile: neighbor, request: false }],
    new Map(missingParent.map((region) => [tileKey(region.tile), region])),
    10,
  );
  expect(layer.update(uncovered, false)).toEqual([{ tile: neighbor }]);
});

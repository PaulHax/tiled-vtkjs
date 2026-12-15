import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Getter } from "copc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createCopcTileSource,
  type CopcDecodeState,
  type CopcNodeEntry,
  type CopcPageEntry,
} from "./copcTileSource";
import { createCopcWorkerTileSource } from "./copcWorkerTileSource";
import type {
  CopcWorkerRequest,
  CopcWorkerResponse,
} from "./copcWorkerProtocol";
import { ROOT_KEY, keyFromString, keyToString } from "./octree";
import type { NodeInfo } from "./tileSource";

class FakeWorker {
  readonly sent: CopcWorkerRequest[] = [];
  terminated = false;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  private readonly posts = new Set<() => void>();

  postMessage(message: CopcWorkerRequest): void {
    this.sent.push(message);
    for (const notify of this.posts) notify();
  }

  waitForDecodes(count: number): Promise<void> {
    return new Promise((resolve) => {
      const notify = () => {
        if (
          this.sent.filter((request) => request.type === "decode-tile").length <
          count
        )
          return;
        this.posts.delete(notify);
        resolve();
      };
      this.posts.add(notify);
      notify();
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  terminate(): void {
    this.terminated = true;
  }

  crash(message: string): void {
    for (const listener of this.listeners.get("error") ?? []) {
      listener({ message });
    }
  }

  respond(message: CopcWorkerResponse): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data: message });
    }
  }
}

/**
 * A timer turn runs only once the microtask queue is empty, so any settlement
 * chained off the abort has landed after all `then` callbacks.
 */
const drainMicrotasks = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** The header and shift a hierarchy worker hands its decoders. */
const STATE: CopcDecodeState = {
  copc: { info: { cube: [0, 0, 0, 8, 8, 8] } } as CopcDecodeState["copc"],
  rgbShift: 8,
};

const entryAt = (offset: number): CopcNodeEntry => ({
  pointCount: 2,
  pointDataOffset: offset,
  pointDataLength: 10,
});

/** Opens a source over `workers`, the first of which reads the hierarchy. */
const openSource = async (...workers: FakeWorker[]) => {
  const unused = [...workers];
  const sourcePromise = createCopcWorkerTileSource({
    source: "https://example.test/cloud.copc.laz",
    lazPerfWasmUrl: "https://example.test/laz-perf.wasm",
    createWorker: () => unused.shift() as unknown as Worker,
    workers: workers.length,
  });
  const hierarchy = workers[0]!;
  expect(hierarchy.sent[0]).toMatchObject({
    type: "open",
    source: "https://example.test/cloud.copc.laz",
    lazPerfWasmUrl: "https://example.test/laz-perf.wasm",
  });
  hierarchy.respond({
    type: "opened",
    id: hierarchy.sent[0]!.id,
    metadata: { pointCount: 42 },
    state: STATE,
  });
  return sourcePromise;
};

/** Answers every decoder's open request, then lets the source see it. */
const openDecoders = async (...decoders: FakeWorker[]) => {
  for (const decoder of decoders) {
    expect(decoder.sent[0]).toMatchObject({
      type: "open-decoder",
      state: STATE,
    });
    decoder.respond({ type: "decoder-opened", id: decoder.sent[0]!.id });
  }
  await drainMicrotasks();
};

/** A request left in flight; disposing the source rejects it. */
const leaveInFlight = (request: Promise<unknown>): void => {
  request.catch(() => undefined);
};

const CHILDREN = ["1-0-0-0", "1-1-0-0", "1-0-1-0"];

/** Reads the root page, whose nodes are the root and `CHILDREN`. */
const readRootPage = async (
  source: Awaited<ReturnType<typeof openSource>>,
  hierarchy: FakeWorker,
) => {
  const nodesPromise = source.nodes(ROOT_KEY);
  const request = hierarchy.sent.at(-1)!;
  hierarchy.respond({
    type: "nodes",
    id: request.id,
    nodes: ["0-0-0-0", ...CHILDREN].map((key) => ({
      key: keyFromString(key),
      pointCount: 2,
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      spacing: 1,
    })),
    entries: ["0-0-0-0", ...CHILDREN].map(
      (key, index) => [key, entryAt(index * 10)] as const,
    ),
    pages: [],
  });
  await nodesPromise;
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    async () => new Response(new Uint8Array(10), { status: 206 }),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("COPC worker tile source", () => {
  it("proxies hierarchy and transferable tile payloads", async () => {
    const worker = new FakeWorker();
    const source = await openSource(worker);
    expect(source.metadata()).toEqual({ pointCount: 42 });

    const nodesPromise = source.nodes(ROOT_KEY);
    const nodesRequest = worker.sent.at(-1)!;
    expect(nodesRequest).toMatchObject({ type: "nodes", key: ROOT_KEY });
    worker.respond({
      type: "nodes",
      id: nodesRequest.id,
      nodes: [
        {
          key: ROOT_KEY,
          pointCount: 2,
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          spacing: 1,
        },
      ],
      entries: [["0-0-0-0", entryAt(0)]],
      pages: [],
    });
    expect(await nodesPromise).toHaveLength(1);

    const tilePromise = source.loadTile(ROOT_KEY);
    const tileRequest = worker.sent.at(-1)!;
    const positions = new Float32Array([0, 0, 0, 1, 1, 1]);
    worker.respond({
      type: "tile",
      id: tileRequest.id,
      tile: { origin: [2, 3, 4], positions, pointCount: 2 },
    });
    expect(await tilePromise).toEqual({
      origin: [2, 3, 4],
      positions,
      pointCount: 2,
    });

    source.dispose?.();
    expect(worker.terminated).toBe(true);
  });

  it("keeps an aborted request pending until physical worker work ends", async () => {
    const worker = new FakeWorker();
    const source = await openSource(worker);
    const abort = new AbortController();
    const tilePromise = source.loadTile(ROOT_KEY, { signal: abort.signal });
    const tileRequest = worker.sent.at(-1)!;
    let settled = false;
    void tilePromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    abort.abort();
    await drainMicrotasks();
    expect(settled).toBe(false);
    expect(worker.sent.at(-1)).toEqual({
      type: "cancel",
      id: tileRequest.id,
    });

    worker.respond({
      type: "error",
      id: tileRequest.id,
      error: { name: "AbortError", message: "cancelled" },
    });
    await expect(tilePromise).rejects.toMatchObject({ name: "AbortError" });
    source.dispose?.();
  });

  it("terminates the worker when opening fails", async () => {
    const worker = new FakeWorker();
    const createWorker = vi.fn(() => worker as unknown as Worker);
    const sourcePromise = createCopcWorkerTileSource({
      source: "bad.copc.laz",
      createWorker,
      workers: 3,
    });
    const open = worker.sent[0]!;
    worker.respond({
      type: "error",
      id: open.id,
      error: { name: "DataError", message: "not COPC" },
    });

    await expect(sourcePromise).rejects.toMatchObject({
      name: "DataError",
      message: "not COPC",
    });
    expect(worker.terminated).toBe(true);
    expect(createWorker).toHaveBeenCalledOnce();
  });

  it("reads the hierarchy on one worker and spreads tiles over decoders", async () => {
    const workers = [new FakeWorker(), new FakeWorker(), new FakeWorker()];
    const [hierarchy, first, second] = workers as [
      FakeWorker,
      FakeWorker,
      FakeWorker,
    ];
    const source = await openSource(...workers);
    await openDecoders(first, second);
    await readRootPage(source, hierarchy);
    expect(first.sent).toHaveLength(1);
    expect(second.sent).toHaveLength(1);

    for (const key of CHILDREN)
      leaveInFlight(source.loadTile(keyFromString(key)));
    await Promise.all(workers.map((worker) => worker.waitForDecodes(1)));
    const requests = workers.map((worker) => worker.sent.at(-1)!);
    expect(requests).toHaveLength(CHILDREN.length);
    for (const [index, key] of CHILDREN.entries())
      expect(requests).toContainEqual(
        expect.objectContaining({
          type: "decode-tile",
          key: keyFromString(key),
          entry: entryAt((index + 1) * 10),
        }),
      );
    source.dispose?.();
    expect(workers.every((worker) => worker.terminated)).toBe(true);
  });

  it("keeps the root tile with the worker holding its sampled points", async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    const [hierarchy, decoder] = workers as [FakeWorker, FakeWorker];
    const source = await openSource(...workers);
    await openDecoders(decoder);
    await readRootPage(source, hierarchy);
    leaveInFlight(source.loadTile(keyFromString(CHILDREN[0]!)));
    await hierarchy.waitForDecodes(1);
    leaveInFlight(source.loadTile(ROOT_KEY));
    expect(hierarchy.sent.at(-1)).toEqual({
      type: "load-tile",
      id: expect.any(Number),
      key: ROOT_KEY,
    });
    source.dispose?.();
  });

  it("gives tiles only to decoders that have finished opening", async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    const [hierarchy, decoder] = workers as [FakeWorker, FakeWorker];
    const source = await openSource(...workers);
    await readRootPage(source, hierarchy);
    for (const key of CHILDREN)
      leaveInFlight(source.loadTile(keyFromString(key)));
    await hierarchy.waitForDecodes(3);
    expect(decoder.sent).toHaveLength(1);
    source.dispose?.();
  });

  it("keeps loading on the hierarchy worker when a decoder cannot open", async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    const [hierarchy, decoder] = workers as [FakeWorker, FakeWorker];
    const source = await openSource(...workers);
    decoder.respond({
      type: "error",
      id: decoder.sent[0]!.id,
      error: { name: "RuntimeError", message: "no wasm" },
    });
    await drainMicrotasks();
    expect(decoder.terminated).toBe(true);
    expect(hierarchy.terminated).toBe(false);
    await readRootPage(source, hierarchy);
    leaveInFlight(source.loadTile(keyFromString(CHILDREN[0]!)));
    await hierarchy.waitForDecodes(1);
    expect(hierarchy.sent.at(-1)).toMatchObject({ type: "decode-tile" });
    source.dispose?.();
  });

  it("fails only a crashed decoder's tiles and sends the next to the rest", async () => {
    const workers = [new FakeWorker(), new FakeWorker()];
    const [hierarchy, decoder] = workers as [FakeWorker, FakeWorker];
    const source = await openSource(...workers);
    await openDecoders(decoder);
    await readRootPage(source, hierarchy);
    const onHierarchy = source.loadTile(keyFromString(CHILDREN[0]!));
    await hierarchy.waitForDecodes(1);
    const onDecoder = source.loadTile(keyFromString(CHILDREN[1]!));
    await decoder.waitForDecodes(1);
    expect(decoder.sent.at(-1)).toMatchObject({ type: "decode-tile" });
    decoder.crash("out of memory");
    await expect(onDecoder).rejects.toThrow("out of memory");
    expect(decoder.terminated).toBe(true);
    expect(hierarchy.terminated).toBe(false);
    leaveInFlight(onHierarchy);
    leaveInFlight(source.loadTile(keyFromString(CHILDREN[2]!)));
    await hierarchy.waitForDecodes(2);
    source.dispose?.();
  });
});

describe("COPC optional worker construction", () => {
  it("returns a working disposable source when the browser cannot construct a decoder", async () => {
    const hierarchy = new FakeWorker();
    const createWorker = vi
      .fn()
      .mockReturnValueOnce(hierarchy as unknown as Worker)
      .mockImplementation(() => {
        throw new Error("Worker allocation failed");
      });
    const opening = createCopcWorkerTileSource({
      source: "https://example.test/cloud.copc.laz",
      workers: 3,
      createWorker,
    });
    hierarchy.respond({
      type: "opened",
      id: hierarchy.sent[0]!.id,
      metadata: { pointCount: 42 },
      state: STATE,
    });
    const source = await opening;
    expect(createWorker).toHaveBeenCalledTimes(2);
    expect(hierarchy.terminated).toBe(false);
    await readRootPage(source, hierarchy);
    const tile = source.loadTile(keyFromString(CHILDREN[0]!));
    await hierarchy.waitForDecodes(1);
    const request = hierarchy.sent.at(-1)!;
    hierarchy.respond({
      type: "tile",
      id: request.id,
      tile: {
        origin: [0, 0, 0],
        positions: new Float32Array(6),
        pointCount: 2,
      },
    });
    await expect(tile).resolves.toMatchObject({ pointCount: 2 });
    source.dispose?.();
    expect(hierarchy.terminated).toBe(true);
  });
});

describe("COPC hierarchy requests", () => {
  const fixture = fileURLToPath(
    new URL("../../test/fixtures/multipage.copc.laz", import.meta.url),
  );

  const openHierarchy = async () => {
    const file = readFileSync(fixture);
    const direct = await createCopcTileSource({
      source: Getter.file(fixture),
    });
    const pending: {
      readonly begin: number;
      readonly end: number;
      readonly signal: AbortSignal;
      readonly release: () => void;
    }[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const interval = (init.headers as Record<string, string>).Range!;
      const [begin, stop] = interval.slice(6).split("-").map(Number) as [
        number,
        number,
      ];
      return new Promise<Response>((fulfill) => {
        pending.push({
          begin,
          end: stop + 1,
          signal: init.signal!,
          release: () =>
            fulfill(
              new Response(file.subarray(begin, stop + 1), { status: 206 }),
            ),
        });
      });
    });

    const tileHierarchy = new FakeWorker();
    const pendingOpen = createCopcWorkerTileSource({
      source: "https://example.test/multipage.copc.laz",
      lazPerfWasmUrl: "https://example.test/laz-perf.wasm",
      createWorker: () => tileHierarchy as unknown as Worker,
      workers: 1,
    });
    tileHierarchy.respond({
      type: "opened",
      id: tileHierarchy.sent[0]!.id,
      metadata: direct.metadata(),
      state: direct.decodeState,
    });
    const fixtureSource = await pendingOpen;

    const expectedRoot = await direct.nodes(ROOT_KEY);
    const actualRoot = fixtureSource.nodes(ROOT_KEY);
    tileHierarchy.respond({
      type: "nodes",
      id: tileHierarchy.sent.at(-1)!.id,
      nodes: expectedRoot,
      entries: expectedRoot.flatMap((node) =>
        node.pageRef
          ? []
          : [[keyToString(node.key), direct.entry(node.key)!] as const],
      ),
      pages: expectedRoot.flatMap((node) =>
        node.pageRef
          ? [[keyToString(node.key), direct.page(node.key)!] as const]
          : [],
      ),
    });
    return {
      source: fixtureSource,
      direct,
      hierarchy: tileHierarchy,
      pending,
      expectedRoot,
      actualRoot: await actualRoot,
    };
  };

  it("matches direct traversal in two reads while the worker decodes points", async () => {
    const {
      source: fixtureSource,
      direct,
      hierarchy,
      pending,
      expectedRoot,
      actualRoot,
    } = await openHierarchy();
    const read = new Map<string, NodeInfo[]>([
      [keyToString(ROOT_KEY), actualRoot],
    ]);
    const expectedValue = new Map<string, NodeInfo[]>([
      [keyToString(ROOT_KEY), expectedRoot],
    ]);

    leaveInFlight(fixtureSource.loadTile(ROOT_KEY));
    expect(fixtureSource.canRead!("hierarchy", ROOT_KEY)).toBe(false);
    const initialRequestCount = hierarchy.sent.length;

    let frontier = expectedRoot.filter((node) => node.pageRef);
    expect(frontier.length).toBeGreaterThan(1);
    const ranges: { begin: number; end: number }[] = [];
    const covers = ({ pageOffset, pageLength }: CopcPageEntry) =>
      ranges.some(
        ({ begin, end }) =>
          begin <= pageOffset && pageOffset + pageLength <= end,
      );
    while (frontier.length) {
      pending.length = 0;
      const reads = frontier.map((node) =>
        fixtureSource.stagedNodes!(node.key)!.read(),
      );
      await drainMicrotasks();
      expect(pending.length).toBeLessThanOrEqual(1);
      ranges.push(...pending);
      for (const node of frontier)
        expect(covers(direct.page(node.key)!)).toBe(true);
      pending.forEach(({ release }) => release());
      const outputs = await Promise.all(reads);
      const nextValue: NodeInfo[] = [];
      for (const [index, node] of frontier.entries()) {
        read.set(keyToString(node.key), outputs[index]!);
        const baseline = await direct.nodes(node.key);
        expectedValue.set(keyToString(node.key), baseline);
        nextValue.push(...baseline.filter((child) => child.pageRef));
      }
      frontier = nextValue;
    }
    expect(read).toEqual(expectedValue);
    // Each level fits one request, including the 60-byte gaps between pages.
    expect(ranges).toHaveLength(2);
    expect(hierarchy.sent).toHaveLength(initialRequestCount);
    for (const infos of expectedValue.values())
      for (const node of infos)
        if (!node.pageRef && keyToString(node.key) !== keyToString(ROOT_KEY))
          expect(fixtureSource.stagedTile!(node.key)).toBeDefined();
    fixtureSource.dispose?.();
  });

  it("delivers a shared response to the remaining reader", async () => {
    const { source, direct, pending, expectedRoot } = await openHierarchy();
    const [first, second] = expectedRoot.filter((node) => node.pageRef);
    const read = (keyName: NodeInfo["key"], controller: AbortController) =>
      source.stagedNodes!(keyName)!.read(controller.signal);

    const cancelled = new AbortController();
    const retained = new AbortController();
    const readCount = [
      read(first!.key, cancelled),
      read(second!.key, retained),
    ];
    await drainMicrotasks();
    expect(pending).toHaveLength(1);
    cancelled.abort();
    await expect(readCount[0]).rejects.toMatchObject({ name: "AbortError" });
    expect(pending[0]!.signal.aborted).toBe(false);
    pending[0]!.release();
    expect(await readCount[1]).toEqual(await direct.nodes(second!.key));
    source.dispose?.();
  });

  it("cancels the request when its last reader leaves", async () => {
    const { source, pending, expectedRoot } = await openHierarchy();
    const [first, second] = expectedRoot.filter((node) => node.pageRef);
    const controllers = [new AbortController(), new AbortController()];
    const abandoned = [first!, second!].map((node, itemIndex) =>
      source.stagedNodes!(node.key)!.read(controllers[itemIndex]!.signal),
    );
    await drainMicrotasks();
    expect(pending).toHaveLength(1);
    controllers[0]!.abort();
    expect(pending[0]!.signal.aborted).toBe(false);
    controllers[1]!.abort();
    for (const loading of abandoned)
      await expect(loading).rejects.toMatchObject({ name: "AbortError" });
    expect(pending[0]!.signal.aborted).toBe(true);
    source.dispose?.();
  });
});

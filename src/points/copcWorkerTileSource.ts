import { TileAttemptsExhausted } from "../core/retryPolicy";
import {
  copcByteRanges,
  describeCopcHierarchyPage,
  readCopcHierarchyPage,
  type CopcNodeEntry,
  type CopcPageEntry,
} from "./copcTileSource";
import { createHierarchyPageReads } from "./copcPageReads";
import type {
  CopcWorkerError,
  CopcWorkerRequest,
  CopcWorkerResponse,
} from "./copcWorkerProtocol";
import { ROOT_KEY, keyToString, type VoxelKey } from "./octree";
import type {
  LoadOptions,
  NodeInfo,
  StagedNodesRead,
  StagedTileRead,
  TileData,
  TileSource,
} from "./tileSource";

export type CopcWorkerTileSourceOptions = {
  readonly signal?: AbortSignal;
  /** Remote COPC URL or a local file/blob sent to the source workers. */
  readonly source: string | Blob;
  /** A fresh module worker, owned and terminated by the returned source. */
  readonly createWorker: () => Worker;
  /** URL of laz-perf.wasm. Defaults to `laz-perf.wasm` beside the document. */
  readonly lazPerfWasmUrl?: string;
  /**
   * Workers decoding tiles; the first also reads the hierarchy. Defaults to
   * one fewer than the logical cores, from one to three.
   */
  readonly workers?: number;
};

type PendingRequest = {
  readonly resolve: (response: CopcWorkerResponse) => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  aborted: boolean;
};

/** One worker and the requests it has not answered yet. */
type Channel = {
  readonly send: (
    request: CopcWorkerRequest,
    signal?: AbortSignal,
    transfer?: Transferable[],
  ) => Promise<CopcWorkerResponse>;
  readonly inFlight: () => number;
  /** Idempotent: fail everything in flight and stop the worker. */
  readonly close: (error: unknown) => void;
};

const abortReason = (signal: AbortSignal | undefined): unknown =>
  signal?.reason ?? new DOMException("The operation was aborted", "AbortError");

const remoteError = (input: CopcWorkerError): Error => {
  if (input.exhausted)
    return new TileAttemptsExhausted(
      input.exhausted.attempts,
      input.exhausted.detail,
    );
  const error = new Error(input.message);
  error.name = input.name;
  return error;
};

const defaultWasmUrl = (): string => {
  if (typeof document === "undefined") return "laz-perf.wasm";
  return new URL("laz-perf.wasm", document.baseURI).href;
};

const defaultWorkerCount = (): number => {
  const cores = globalThis.navigator?.hardwareConcurrency ?? 2;
  return Math.max(1, Math.min(3, cores - 1));
};

/**
 * A channel settles an aborted request only after its worker reports that the
 * physical operation ended. `LodController` can therefore keep using promise
 * lifetime as its real concurrency ceiling even when an abort arrives during
 * synchronous WASM decoding.
 */
const openChannel = (worker: Worker, fail: (error: Error) => void): Channel => {
  const pending = new Map<number, PendingRequest>();
  let closed = false;

  const detach = (request: PendingRequest): void =>
    request.signal?.removeEventListener("abort", request.onAbort);

  const onMessage = (event: MessageEvent<CopcWorkerResponse>): void => {
    const request = pending.get(event.data.id);
    if (request === undefined) return;
    pending.delete(event.data.id);
    detach(request);
    if (request.aborted) {
      request.reject(abortReason(request.signal));
    } else if (event.data.type === "error") {
      request.reject(remoteError(event.data.error));
    } else {
      request.resolve(event.data);
    }
  };
  const onError = (event: ErrorEvent): void =>
    fail(new Error(event.message || "COPC worker failed"));
  const onMessageError = (): void =>
    fail(new Error("COPC worker returned an unreadable message"));
  worker.addEventListener("message", onMessage);
  worker.addEventListener("error", onError);
  worker.addEventListener("messageerror", onMessageError);

  return {
    send: (request, signal, transfer = []) => {
      if (closed) return Promise.reject(new Error("COPC source is disposed"));
      if (signal?.aborted) return Promise.reject(abortReason(signal));
      return new Promise((resolve, reject) => {
        const onAbort = (): void => {
          const current = pending.get(request.id);
          if (current === undefined || current.aborted) return;
          current.aborted = true;
          try {
            worker.postMessage({ type: "cancel", id: request.id });
          } catch {
            fail(new Error("Could not cancel COPC worker request"));
          }
        };
        pending.set(request.id, {
          resolve,
          reject,
          signal,
          onAbort,
          aborted: false,
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          worker.postMessage(request, transfer);
        } catch {
          fail(new Error("Could not send COPC worker request"));
        }
      });
    },
    inFlight: () => pending.size,
    close: (error) => {
      if (closed) return;
      closed = true;
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.removeEventListener("messageerror", onMessageError);
      for (const request of pending.values()) {
        detach(request);
        request.reject(error);
      }
      pending.clear();
      worker.terminate();
    },
  };
};

/**
 * Decode COPC tiles off the main thread and expose independent range reads.
 *
 * The first worker opens the file and reads the hierarchy. The others are
 * decoders, opened from the header and colour shift the first one sampled;
 * each tile goes to the least busy worker, with its file location attached
 * for a decoder. Decoding is what bounds a COPC stream once its ranges are in
 * flight, so this multiplies how fast a view fills in. The hierarchy worker
 * failing fails the whole source, as it would with one worker; a decoder only
 * adds capacity, so one that fails is dropped and the tiles it held fail,
 * to be retried on the workers left.
 */
export const createCopcWorkerTileSource = async (
  options: CopcWorkerTileSourceOptions,
): Promise<TileSource> => {
  options.signal?.throwIfAborted();
  const lifetime = new AbortController();
  const workerCount = Math.max(
    1,
    Math.min(4, Math.floor(options.workers ?? defaultWorkerCount())),
  );
  const lazPerfWasmUrl = options.lazPerfWasmUrl ?? defaultWasmUrl();
  const channels = new Set<Channel>();
  let disposed = false;
  let nextId = 0;

  const teardown = (error: unknown): void => {
    if (disposed) return;
    disposed = true;
    lifetime.abort(error);
    for (const channel of channels) channel.close(error);
    channels.clear();
  };
  const abortOpen = (): void => teardown(abortReason(options.signal));
  options.signal?.addEventListener("abort", abortOpen, { once: true });
  let hierarchy!: Channel;
  let opened: CopcWorkerResponse;
  try {
    hierarchy = openChannel(options.createWorker(), teardown);
    channels.add(hierarchy);
    opened = await hierarchy.send(
      {
        type: "open",
        id: ++nextId,
        source: options.source,
        lazPerfWasmUrl,
      },
      lifetime.signal,
    );
  } catch (error) {
    teardown(error);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", abortOpen);
  }
  options.signal?.throwIfAborted();
  if (opened.type !== "opened") {
    const error = new Error(
      `COPC worker returned ${opened.type} while opening`,
    );
    teardown(error);
    throw error;
  }
  const { metadata, state } = opened;

  /** Decoders that have finished opening; only these are given tiles. */
  const decoders: Channel[] = [];
  const drop = (decoder: Channel, error: unknown): void => {
    decoder.close(error);
    channels.delete(decoder);
    const index = decoders.indexOf(decoder);
    if (index >= 0) decoders.splice(index, 1);
  };
  let decoderConstructionFailed = false;
  const openDecoder = async () => {
    let decoder: Channel | undefined;
    try {
      lifetime.signal.throwIfAborted();
      decoder = openChannel(options.createWorker(), (error) => {
        if (decoder) drop(decoder, error);
      });
      channels.add(decoder);
      await decoder.send(
        {
          type: "open-decoder",
          id: ++nextId,
          lazPerfWasmUrl,
          state,
        },
        lifetime.signal,
      );
      if (channels.has(decoder)) decoders.push(decoder);
    } catch (error) {
      if (decoder) drop(decoder, error);
      else decoderConstructionFailed = true;
    }
  };
  for (
    let index = 1;
    index < workerCount && !decoderConstructionFailed;
    index += 1
  )
    void openDecoder();

  // File offsets let any available decoder load a node.
  const entries = new Map<string, CopcNodeEntry>();
  const pageList = new Map<string, CopcPageEntry>();
  const rootKey = keyToString(ROOT_KEY);

  const channelFor = (key: VoxelKey): Channel => {
    const keyString = keyToString(key);
    let channel = hierarchy;
    // The worker that opened the file keeps the root sample.
    if (keyString !== rootKey && entries.has(keyString)) {
      for (const decoder of decoders)
        if (decoder.inFlight() < channel.inFlight()) channel = decoder;
    }
    return channel;
  };

  const url = typeof options.source === "string" ? options.source : undefined;
  const readRange = copcByteRanges(options.source);
  const pageRequests = createHierarchyPageReads(readRange);
  const withLifetime = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  const requestTile = async (
    channel: Channel,
    request: CopcWorkerRequest,
    signal?: AbortSignal,
    transfer?: Transferable[],
  ) => {
    const response = await channel.send(
      request,
      withLifetime(signal),
      transfer,
    );
    if (response.type !== "tile")
      throw new Error(`COPC worker returned ${response.type} for tile`);
    return response.tile;
  };
  const stagedTile = (key: VoxelKey): StagedTileRead | undefined => {
    const keyString = keyToString(key);
    const entry = entries.get(keyString);
    if (!entry || keyString === rootKey) return;
    return {
      url,
      async read(signal) {
        const bytes = (
          await readRange(
            entry.pointDataOffset,
            entry.pointDataOffset + entry.pointDataLength,
            withLifetime(signal),
          )
        ).buffer;
        return (decodeSignal) =>
          requestTile(
            channelFor(key),
            { type: "decode-tile", id: ++nextId, key, entry, bytes },
            decodeSignal,
            [bytes],
          );
      },
    };
  };

  const indexHierarchy = (
    nodeEntries: readonly (readonly [string, CopcNodeEntry])[],
    pageEntries: readonly (readonly [string, CopcPageEntry])[],
  ) => {
    for (const [keyString, item] of nodeEntries) entries.set(keyString, item);
    for (const [keyString, storagePage] of pageEntries) {
      pageList.set(keyString, storagePage);
      pageRequests.register({
        begin: storagePage.pageOffset,
        end: storagePage.pageOffset + storagePage.pageLength,
      });
    }
  };

  // Only the root needs a worker. Child page offsets let us bypass busy decoders.
  const stagedNodes = (lookupKey: VoxelKey): StagedNodesRead | undefined => {
    const keyString = keyToString(lookupKey);
    const page = pageList.get(keyString);
    if (!page || keyString === rootKey) return;
    return {
      url,
      async read(abortSignal) {
        const branchData = await readCopcHierarchyPage(
          pageRequests.read,
          page,
          withLifetime(abortSignal),
        );
        const hierarchyPage = describeCopcHierarchyPage(state.copc, branchData);
        indexHierarchy(hierarchyPage.nodes, hierarchyPage.pages);
        return hierarchyPage.infos;
      },
    };
  };

  return {
    canRead: (kind, key) => {
      const channel = kind === "hierarchy" ? hierarchy : channelFor(key);
      return disposed || channel.inFlight() === 0;
    },
    metadata: () => metadata,
    stagedTile,
    stagedNodes,

    async nodes(key: VoxelKey, load?: LoadOptions): Promise<NodeInfo[]> {
      const prepared = stagedNodes(key);
      if (prepared) return prepared.read(load?.signal);
      const response = await hierarchy.send(
        { type: "nodes", id: ++nextId, key },
        load?.signal,
      );
      if (response.type !== "nodes") {
        throw new Error(`COPC worker returned ${response.type} for hierarchy`);
      }
      indexHierarchy(response.entries, response.pages);
      return response.nodes;
    },

    async loadTile(key, load): Promise<TileData> {
      const entry = entries.get(keyToString(key));
      if (entry)
        load?.memory?.resize(
          Math.max(
            load.memory.bytes(),
            entry.pointCount * (state.copc.header.pointDataRecordLength + 30) +
              entry.pointDataLength * 2,
          ),
        );
      const signal = load?.signal;
      const staged = stagedTile(key);
      if (staged) {
        const decode = await staged.read(signal);
        return decode(signal);
      }
      return requestTile(
        hierarchy,
        { type: "load-tile", id: ++nextId, key },
        signal,
      );
    },

    dispose() {
      teardown(new Error("COPC source is disposed"));
    },
  };
};

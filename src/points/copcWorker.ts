import { TileAttemptsExhausted } from "../core/retryPolicy";
import { createLazPerf } from "laz-perf/lib/worker";

import {
  copcByteRanges,
  createCopcTileSource,
  decodeCopcTile,
  type CopcDecodeState,
  type CopcNodeEntry,
  type CopcPageEntry,
  type CopcTileSource,
} from "./copcTileSource";
import type {
  CopcWorkerError,
  CopcWorkerRequest,
  CopcWorkerResponse,
} from "./copcWorkerProtocol";
import { keyToString } from "./octree";

type WorkerScope = {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<CopcWorkerRequest>) => void,
  ): void;
  postMessage(message: CopcWorkerResponse, transfer?: Transferable[]): void;
};

const serializedError = (error: unknown): CopcWorkerError =>
  error instanceof Error
    ? {
        name: error.name,
        message: error.message,
        ...(error instanceof TileAttemptsExhausted
          ? { exhausted: { attempts: error.attempts, detail: error.detail } }
          : {}),
      }
    : { name: "Error", message: String(error) };

/**
 * Start the worker endpoint used by `createCopcWorkerTileSource`.
 *
 * One worker of a source opens the file and reads its hierarchy; the rest are
 * decoders, opened from the state that one hands over. Tile decode requests
 * carry the node entry and its compressed bytes.
 */
export const serveCopcTileSourceWorker = (
  scope: WorkerScope = globalThis as unknown as WorkerScope,
): void => {
  let source: CopcTileSource | null = null;
  let decodeState: CopcDecodeState | undefined;
  let lazPerf: Awaited<ReturnType<typeof createLazPerf>> | undefined;
  const operations = new Map<number, AbortController>();

  const respondError = (id: number, error: unknown): void =>
    scope.postMessage({ type: "error", id, error: serializedError(error) });

  const run = async (request: CopcWorkerRequest): Promise<void> => {
    if (request.type === "cancel") {
      operations.get(request.id)?.abort();
      return;
    }

    if (request.type === "open" || request.type === "open-decoder") {
      try {
        lazPerf = await createLazPerf({
          locateFile: () => request.lazPerfWasmUrl,
        });
        if (request.type === "open") {
          source = await createCopcTileSource({
            source: copcByteRanges(request.source),
            lazPerf,
          });
          decodeState = source.decodeState;
          scope.postMessage({
            type: "opened",
            id: request.id,
            metadata: source.metadata(),
            state: source.decodeState,
          });
        } else {
          decodeState = request.state;
          scope.postMessage({ type: "decoder-opened", id: request.id });
        }
      } catch (error) {
        respondError(request.id, error);
      }
      return;
    }

    const operation = new AbortController();
    operations.set(request.id, operation);
    try {
      if (request.type === "nodes") {
        if (source === null) throw new Error("COPC worker holds no hierarchy");
        const nodes = await source.nodes(request.key, {
          signal: operation.signal,
        });
        operation.signal.throwIfAborted();
        const entries: (readonly [string, CopcNodeEntry])[] = [];
        const pageList: (readonly [string, CopcPageEntry])[] = [];
        for (const { key, pageRef } of nodes) {
          if (pageRef) {
            const page = source.page(key);
            if (page) pageList.push([keyToString(key), page]);
          } else {
            const entry = source.entry(key);
            if (entry) entries.push([keyToString(key), entry]);
          }
        }
        scope.postMessage({
          type: "nodes",
          id: request.id,
          nodes,
          entries,
          pages: pageList,
        });
      } else {
        const signal = operation.signal;
        let tile;
        if (request.type === "decode-tile") {
          if (!decodeState) throw new Error("COPC worker is not open");
          tile = await decodeCopcTile(
            decodeState,
            lazPerf,
            request.key,
            request.entry,
            request.bytes,
            signal,
          );
        } else {
          if (!source) throw new Error("COPC worker holds no hierarchy");
          tile = await source.loadTile(request.key, { signal });
        }
        operation.signal.throwIfAborted();
        const transfer: Transferable[] = [tile.positions.buffer];
        if (tile.rgb !== undefined) transfer.push(tile.rgb.buffer);
        scope.postMessage({ type: "tile", id: request.id, tile }, transfer);
      }
    } catch (error) {
      respondError(request.id, error);
    } finally {
      operations.delete(request.id);
    }
  };

  scope.addEventListener("message", (event) => {
    void run(event.data);
  });
};

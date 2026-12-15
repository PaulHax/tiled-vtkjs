import type { TileId } from "../../core/webMercator";
import { createWorkerPool, type WorkerReply } from "../../core/workerPool";
import type {
  CompiledStyle,
  ResolvedVectorSource,
  StyleSpecification,
} from "../style/compileStyle";
import type { VectorTileData } from "./vectorTileData";

export type VectorWorkerRequest =
  | {
      readonly kind: "style";
      readonly revision: number;
      readonly document: StyleSpecification;
    }
  | {
      readonly kind: "tile";
      readonly id: number;
      readonly revision: number;
      readonly source: string;
      readonly sourceZoom: Pick<ResolvedVectorSource, "minzoom" | "maxzoom">;
      readonly tile: TileId;
      readonly bytes: ArrayBuffer;
    }
  | { readonly kind: "cancel"; readonly id: number };

export type VectorWorkerResponse = WorkerReply<VectorTileData>;

export type VectorTileJob = Readonly<{
  source: string;
  tile: TileId;
  /** The worker takes ownership of the response buffer. */
  bytes: ArrayBuffer;
}>;

/** Use at most two workers through eight logical cores, then four. */
export const vectorWorkerLimit = (hardwareConcurrency: number): number =>
  Math.max(
    1,
    Math.min(hardwareConcurrency <= 8 ? 2 : 4, hardwareConcurrency - 1),
  );

/** Compile the style once per worker. */
export const createVectorTileWorkers = (
  mapStyle: Pick<CompiledStyle, "revision" | "document" | "sources">,
) => {
  const decoders = createWorkerPool<VectorTileData>({
    spawn: () => {
      const tileWorker = new Worker(
        new URL("./vectorTile.worker.ts", import.meta.url),
        { type: "module" },
      );
      const detail: VectorWorkerRequest = {
        kind: "style",
        revision: mapStyle.revision,
        document: mapStyle.document,
      };
      try {
        tileWorker.postMessage(detail);
        return tileWorker;
      } catch (error) {
        tileWorker.terminate();
        throw error;
      }
    },
    concurrency: vectorWorkerLimit(navigator.hardwareConcurrency || 2),
    closed: "Vector tile workers closed",
    cancel: (worker, id) => worker.postMessage({ kind: "cancel", id }),
    stopped: "Vector tile worker stopped",
  });

  return {
    /** Sending detaches the buffer. */
    decode(
      job: VectorTileJob,
      abortSignal: AbortSignal,
    ): Promise<VectorTileData> {
      return decoders.run(abortSignal, (worker, id) => {
        const inputSource = mapStyle.sources[job.source];
        if (!inputSource)
          throw new Error("Missing vector source " + job.source);
        const pendingRequest: VectorWorkerRequest = {
          kind: "tile",
          id,
          revision: mapStyle.revision,
          source: job.source,
          sourceZoom: {
            minzoom: inputSource.minzoom,
            maxzoom: inputSource.maxzoom,
          },
          tile: job.tile,
          bytes: job.bytes,
        };
        worker.postMessage(pendingRequest, [job.bytes]);
      });
    },
    pending: decoders.pending,
    dispose: decoders.dispose,
  };
};

export type VectorTileWorkers = ReturnType<typeof createVectorTileWorkers>;

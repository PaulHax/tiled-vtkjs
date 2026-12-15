import { compileStyleLayers, type CompiledLayer } from "../style/compileStyle";
import { buildVectorTileData, inflateVectorTile } from "./buildVectorTile";
import { vectorTileDataTransfer } from "./vectorTileData";
import type {
  VectorWorkerRequest,
  VectorWorkerResponse,
} from "./vectorTileWorkers";

type DecodedStyle = {
  readonly revision: number;
  readonly layers: readonly CompiledLayer[];
};

let mapStyle: DecodedStyle | undefined;
/** Cancellation ends when the worker replies. */
const activeRequests = new Set<number>();

const respond = (reply: VectorWorkerResponse, transfer: ArrayBuffer[] = []) =>
  globalThis.postMessage(reply, { transfer });

globalThis.addEventListener(
  "message",
  async ({ data: payload }: MessageEvent<VectorWorkerRequest>) => {
    switch (payload.kind) {
      case "style":
        mapStyle = {
          revision: payload.revision,
          layers: compileStyleLayers(payload.document).layers,
        };
        return;
      case "cancel":
        activeRequests.delete(payload.id);
        return;
      case "tile": {
        const { id: identifier } = payload;
        activeRequests.add(identifier);
        try {
          if (!mapStyle || mapStyle.revision !== payload.revision)
            throw new Error("Worker lacks style revision " + payload.revision);
          const { layers: mapLayers } = mapStyle;
          const byteView = await inflateVectorTile(
            new Uint8Array(payload.bytes),
          );
          if (!activeRequests.has(identifier)) return;
          const inputValue = buildVectorTileData(byteView, {
            layers: mapLayers,
            source: payload.source,
            sourceZoom: payload.sourceZoom,
            tile: payload.tile,
          });
          respond(
            { id: identifier, value: inputValue },
            vectorTileDataTransfer(inputValue),
          );
        } catch (cause) {
          if (activeRequests.has(identifier))
            respond({
              id: identifier,
              error: cause instanceof Error ? cause.message : String(cause),
            });
        } finally {
          activeRequests.delete(identifier);
        }
        return;
      }
    }
  },
);

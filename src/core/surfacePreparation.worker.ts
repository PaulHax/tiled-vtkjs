import { decodeRasterImage } from "./rasterImagery";
import { tessellatePatch } from "./surfacePatch";
import type {
  SurfaceWorkerRequest,
  SurfaceWorkerResponse,
} from "./surfacePreparation";
import { decodeElevationTile } from "./terrainHeight";

globalThis.addEventListener(
  "message",
  async ({ data }: MessageEvent<SurfaceWorkerRequest>) => {
    const { id, task } = data;
    const send = (
      reply: SurfaceWorkerResponse,
      buffers: ArrayBufferLike[] = [],
    ) => globalThis.postMessage(reply, { transfer: buffers as Transferable[] });
    try {
      switch (task.kind) {
        case "patch": {
          const { tile, frame, options, heights } = task;
          let i = 0;
          const value = tessellatePatch(frame, tile, {
            ...options,
            height: heights ? () => heights[i++] : undefined,
          });
          const buffers = [
            value.offsets,
            value.uvs,
            value.scenePositions,
            value.heights,
            value.renderedPositions,
            value.validHeights,
          ].flatMap((view) => (view ? [view.buffer] : []));
          send({ id, value }, buffers);
          break;
        }
        case "raster": {
          const value = await decodeRasterImage(
            task.blob,
            task.tile,
            task.size,
            task.noDataRgb,
          );
          send({ id, value }, [value.pixels.buffer]);
          break;
        }
        case "elevation": {
          const value = await decodeElevationTile(
            task.blob,
            task.tile,
            task.size,
            task.encoding,
            task.noDataAlpha,
          );
          send({ id, value }, [value.heights.buffer]);
          break;
        }
      }
    } catch (error) {
      send({
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
);

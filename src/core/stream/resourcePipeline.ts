import { createRequestQueue } from "./requestQueue";
import { createTileCache } from "./tileCache";
import { createUploadQueue } from "./uploadQueue";

export type ResourcePipeline = ReturnType<typeof createResourcePipeline>;

export const createResourcePipeline = (
  cacheBytes: number,
  invalidate: () => void,
  processors: number,
) => {
  const requests = createRequestQueue({
    decodeSlots: Math.max(1, Math.min(8, processors - 1)),
  });
  const uploads = createUploadQueue(invalidate);
  const cache = createTileCache({ maxBytes: cacheBytes });
  const pressureListeners = new Set<() => void>();
  let saturated = false;
  let totalReady = 0;
  let frame = 0;
  let timestamp = 0;
  const finishSelection = () => {
    cache.trim(frame);
    const full = cache.isFull();
    if (full === saturated) return;
    saturated = full;
    for (const listener of pressureListeners) listener();
    invalidate();
  };
  return {
    requests,
    uploads,
    cache,
    invalidate,
    saturated: () => saturated,
    onCachePressure(listener: () => void) {
      pressureListeners.add(listener);
      return () => {
        pressureListeners.delete(listener);
      };
    },
    get frame() {
      return frame;
    },
    get timestamp() {
      return timestamp;
    },
    beginFrame(next: number, time: number) {
      frame = next;
      timestamp = time;
    },
    /** Request a frame for a newly resident tile. */
    tileReady() {
      totalReady += 1;
      invalidate();
    },
    submit(moving: boolean) {
      requests.pump();
      const before = totalReady;
      const drained = uploads.flush(moving ? 2 : 7);
      return { ...drained, readyTiles: totalReady - before };
    },
    /** Trim the cache even when device setup still blocks uploads. */
    endSelection: finishSelection,
    endFrame() {
      finishSelection();
      if (uploads.pending) invalidate();
    },
    dispose() {
      requests.dispose();
      uploads.clear();
      cache.clear();
      pressureListeners.clear();
    },
  };
};

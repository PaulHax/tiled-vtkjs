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
  let frame = 0;
  let timestamp = 0;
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
    submit(moving: boolean) {
      requests.pump();
      return uploads.flush(moving ? 2 : 7);
    },
    endFrame() {
      cache.trim(frame);
      const pressure = cache.isFull();
      if (pressure !== saturated) {
        saturated = pressure;
        for (const listener of pressureListeners) listener();
        invalidate();
      }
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

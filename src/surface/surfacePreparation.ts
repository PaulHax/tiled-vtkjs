import type { RasterImage, RasterSource } from "./rasterImagery";
import type { SceneFrame } from "../core/sceneFrame";
import type { PatchOptions, SurfacePatch } from "./surfacePatch";
import type { ElevationTile, TerrainSource } from "./terrainHeight";
import type { TileId } from "../core/webMercator";

type PatchPreparation = {
  readonly kind: "patch";
  readonly frame: SceneFrame;
  readonly tile: TileId;
  readonly options: Omit<PatchOptions, "height">;
  readonly heights?: Float64Array<ArrayBuffer>;
};
type RasterPreparation = {
  readonly kind: "raster";
  readonly blob: Blob;
  readonly tile: TileId;
  readonly size: number;
  readonly noDataRgb?: RasterSource["noDataRgb"];
};
type ElevationPreparation = {
  readonly kind: "elevation";
  readonly blob: Blob;
  readonly tile: TileId;
  readonly size: number;
  readonly encoding: TerrainSource["encoding"];
  readonly noDataAlpha?: number;
};
export type SurfaceTask =
  | PatchPreparation
  | RasterPreparation
  | ElevationPreparation;
export type SurfaceTaskResult = SurfacePatch | RasterImage | ElevationTile;
export type SurfaceWorkerRequest = {
  readonly id: number;
  readonly task: SurfaceTask;
};
export type SurfaceWorkerResponse =
  | { readonly id: number; readonly value: SurfaceTaskResult }
  | { readonly id: number; readonly error: string };

type Pending = {
  readonly resolve: (result: SurfaceTaskResult) => void;
  readonly reject: (error: unknown) => void;
  readonly detach: () => void;
};
type Slot = { readonly worker: Worker; readonly pending: Map<number, Pending> };

export const createSurfacePreparation = () => {
  const slots: Slot[] = [];
  const concurrency = Math.max(
    1,
    Math.min(4, (navigator.hardwareConcurrency || 2) - 1),
  );
  let id = 0;
  let closed = false;

  const fail = (slot: Slot, error: unknown) => {
    for (const request of slot.pending.values()) {
      request.detach();
      request.reject(error);
    }
    slot.pending.clear();
  };
  const choose = () => {
    const idle = slots.find((slot) => slot.pending.size === 0);
    if (idle) return idle;
    if (slots.length >= concurrency)
      return slots.reduce((least, slot) =>
        slot.pending.size < least.pending.size ? slot : least,
      );
    const worker = new Worker(
      new URL("./surfacePreparation.worker.ts", import.meta.url),
      { type: "module" },
    );
    const slot: Slot = { worker, pending: new Map() };
    slots.push(slot);
    worker.addEventListener(
      "message",
      ({ data }: MessageEvent<SurfaceWorkerResponse>) => {
        const request = slot.pending.get(data.id);
        if (!request) return;
        slot.pending.delete(data.id);
        request.detach();
        if ("error" in data) request.reject(new Error(data.error));
        else request.resolve(data.value);
      },
    );
    worker.addEventListener("error", ({ message }) => {
      worker.terminate();
      slots.splice(slots.indexOf(slot), 1);
      fail(slot, new Error(message || "Surface preparation worker stopped"));
    });
    return slot;
  };

  const run = <T extends SurfaceTaskResult>(
    task: SurfaceTask,
    signal: AbortSignal,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (closed)
        throw new DOMException("Surface preparation closed", "AbortError");
      const slot = choose();
      const requestId = id++;
      const abort = () => {
        slot.pending.delete(requestId);
        reject(signal.reason);
      };
      const detach = () => signal.removeEventListener("abort", abort);
      slot.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        detach,
      });
      signal.addEventListener("abort", abort, { once: true });
      const request: SurfaceWorkerRequest = { id: requestId, task };
      try {
        slot.worker.postMessage(
          request,
          task.kind === "patch" && task.heights ? [task.heights.buffer] : [],
        );
      } catch (error) {
        detach();
        slot.pending.delete(requestId);
        reject(error);
      }
    });

  return {
    patch: (task: Omit<PatchPreparation, "kind">, signal: AbortSignal) =>
      run<SurfacePatch>({ kind: "patch", ...task }, signal),
    raster: (task: Omit<RasterPreparation, "kind">, signal: AbortSignal) =>
      run<RasterImage>({ kind: "raster", ...task }, signal),
    elevation: (
      task: Omit<ElevationPreparation, "kind">,
      signal: AbortSignal,
    ) => run<ElevationTile>({ kind: "elevation", ...task }, signal),
    dispose() {
      closed = true;
      for (const slot of slots) {
        slot.worker.terminate();
        fail(
          slot,
          new DOMException("Surface preparation closed", "AbortError"),
        );
      }
      slots.length = 0;
    },
  };
};

export type SurfacePreparation = ReturnType<typeof createSurfacePreparation>;

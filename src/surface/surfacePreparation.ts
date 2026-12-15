import type { DecodedImageryTile } from "./imagery";
import type { RasterSource } from "./rasterImagery";
import type { SceneFrame } from "../core/sceneFrame";
import type { PatchOptions, SurfacePatch } from "./surfacePatch";
import type { ElevationTile, TerrainSource } from "./terrainHeight";
import type { TileId } from "../core/webMercator";
import { createWorkerPool, type WorkerReply } from "../core/workerPool";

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
type SurfaceJob = PatchPreparation | RasterPreparation | ElevationPreparation;
type SurfaceJobResult = SurfacePatch | DecodedImageryTile | ElevationTile;
export type SurfaceWorkerRequest = {
  readonly id: number;
  readonly task: SurfaceJob;
};
export type SurfaceWorkerResponse = WorkerReply<SurfaceJobResult>;

const PRIME_TILE_ID = -1;
const PRIME_IMAGE =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABQABeqhXUAAAAABJRU5ErkJggg==";
const primeImage = () =>
  Uint8Array.from(atob(PRIME_IMAGE), (character) => character.charCodeAt(0));

export const createSurfacePreparation = () => {
  const pool = createWorkerPool<SurfaceJobResult>({
    spawn: () =>
      new Worker(new URL("./surfacePreparation.worker.ts", import.meta.url), {
        type: "module",
      }),
    concurrency: Math.max(
      1,
      Math.min(4, (navigator.hardwareConcurrency || 2) - 1),
    ),
    closed: "Surface preparation has ended",
    stopped: "Surface worker exited",
  });

  // Warm the codec with a one-pixel request outside the pool's normal reply
  // IDs.
  const prime: SurfaceWorkerRequest = {
    id: PRIME_TILE_ID,
    task: {
      kind: "raster",
      blob: new Blob([primeImage()], { type: "image/png" }),
      tile: { z: 0, x: 0, y: 0 },
      size: 1,
    },
  };
  pool.warmUp(prime);

  const run = <T extends SurfaceJobResult>(
    task: SurfaceJob,
    signal: AbortSignal,
  ): Promise<T> =>
    pool.run(signal, (worker, id) => {
      const request: SurfaceWorkerRequest = { id, task };
      worker.postMessage(
        request,
        task.kind === "patch" && task.heights ? [task.heights.buffer] : [],
      );
    }) as Promise<T>;

  return {
    patch: (task: Omit<PatchPreparation, "kind">, signal: AbortSignal) =>
      run<SurfacePatch>({ kind: "patch", ...task }, signal),
    raster: (task: Omit<RasterPreparation, "kind">, signal: AbortSignal) =>
      run<DecodedImageryTile>({ kind: "raster", ...task }, signal),
    elevation: (
      task: Omit<ElevationPreparation, "kind">,
      signal: AbortSignal,
    ) => run<ElevationTile>({ kind: "elevation", ...task }, signal),
    dispose: pool.dispose,
  };
};

export type SurfacePreparation = ReturnType<typeof createSurfacePreparation>;

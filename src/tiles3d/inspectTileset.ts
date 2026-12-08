import { IDENTITY, type Mat4 } from "../core/mat4";
import { DecodeWorkerPool } from "./decode/pool";
import { TilesetValidationError } from "./tilesetSource";
import type { TilesetInspection } from "./inspectTilesetWorker";

export type {
  TilesetContentKind,
  TilesetInspection,
} from "./inspectTilesetWorker";

export type InspectTilesetOptions = {
  readonly url: string | URL;
  readonly workerUrl?: string | URL;
  readonly signal?: AbortSignal;
};

/** Inspect a bounded sample of a tileset in the classic decode worker. */
export const inspectTileset = async ({
  url,
  workerUrl,
  signal,
}: InspectTilesetOptions): Promise<TilesetInspection> => {
  signal?.throwIfAborted();
  let href: string;
  try {
    href = new URL(url, globalThis.location?.href).href;
  } catch {
    throw new TilesetValidationError("url", "expected an HTTP(S) URL");
  }
  const pool = new DecodeWorkerPool({ size: 1, workerUrl });
  try {
    const identity = [...IDENTITY] as Mat4;
    const job = pool.decode({
      inspectTileset: { url: href },
      content: new ArrayBuffer(0),
      contentUrl: href,
      revision: "",
      accumulatedTransform: identity,
      tilesetToScene: identity,
      textureCapabilities: {
        capabilityKey: "inspection",
        compressedFormats: [],
      },
    });
    signal?.addEventListener("abort", job.cancel, { once: true });
    try {
      const { inspection } = await job.promise;
      if (!inspection)
        throw new Error("The worker did not inspect the tileset");
      return inspection;
    } finally {
      signal?.removeEventListener("abort", job.cancel);
    }
  } finally {
    pool.dispose();
  }
};

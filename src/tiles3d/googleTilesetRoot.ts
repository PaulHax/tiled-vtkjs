import { IDENTITY, type Mat4 } from "../core/mat4";
import { TileTransportError } from "../core/tileResponse";
import { DecodeWorkerPool } from "./decode/pool";
import { GooglePhotorealisticRootError } from "./googlePhotorealisticSession";
import {
  GOOGLE_TILESET_ORIGIN,
  GOOGLE_TILESET_ROOT,
} from "./googleTileTransport";
import {
  createTilesetRequestPolicy,
  fetchTilesetRequest,
} from "./requestPolicy";
import type { RequestRules } from "../core/stream/requestPolicy";
import {
  readTilesetDocumentBytes,
  TilesetValidationError,
} from "./tilesetSource";

export const googleRequestRules = (apiKey: string): RequestRules => ({
  [GOOGLE_TILESET_ORIGIN]: { query: { key: apiKey } },
});

type RootOptions = {
  readonly apiKey: string;
  readonly workerUrl?: string | URL;
  readonly signal: AbortSignal;
  readonly recordDispatch: () => void;
};

export const loadGoogleTilesetRoot = async ({
  apiKey,
  workerUrl,
  signal,
  recordDispatch,
}: RootOptions) => {
  const policy = createTilesetRequestPolicy(
    GOOGLE_TILESET_ROOT,
    {
      requestRules: googleRequestRules(apiKey),
      restrictContentToRoot: true,
    },
    "google-maps",
  );
  signal.throwIfAborted();
  recordDispatch();
  const response = await fetchTilesetRequest(
    policy,
    GOOGLE_TILESET_ROOT,
    undefined,
    signal,
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new GooglePhotorealisticRootError(response.status);
  }
  const content = await readTilesetDocumentBytes(response, signal).catch(
    (error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof TilesetValidationError) throw error;
      throw new TileTransportError(
        "Google Maps 3D Tiles root body could not be read",
      );
    },
  );
  signal.throwIfAborted();
  const pool = new DecodeWorkerPool({ workerUrl, size: 1 });
  try {
    const placement = [...IDENTITY] as Mat4;
    const job = pool.decode({
      content,
      contentUrl: GOOGLE_TILESET_ROOT,
      revision: "google-maps-root",
      accumulatedTransform: placement,
      tilesetToScene: placement,
      textureCapabilities: {
        capabilityKey: "google-maps-root",
        compressedFormats: [],
      },
      prepareTileset: {
        documentUrl: GOOGLE_TILESET_ROOT,
        geometricErrorScale: "maximum",
        place: false,
      },
    });
    signal.addEventListener("abort", job.cancel, { once: true });
    try {
      const { tileset } = await job.promise;
      if (!tileset)
        throw new Error("The Google Maps root could not be prepared");
      if (tileset.placed)
        throw new Error("Google Maps root includes scene placement");
      return { ...tileset, placed: undefined };
    } finally {
      signal.removeEventListener("abort", job.cancel);
    }
  } finally {
    pool.dispose();
  }
};

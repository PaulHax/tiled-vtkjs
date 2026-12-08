import { featureBuffers } from "../featureMetadata";
import type { Attribution } from "../../core/attribution";
import { copyrightNames } from "../tilesetAttribution";
import type { Vec3 } from "../../core/geometry";
import { tileBytes, type PointTileData } from "../../core/pointTileData";
import {
  readMemoryResponse,
  type BufferedResponse,
} from "../../core/memoryResponse";
import { TileResponseError, TileTransportError } from "../../core/tileResponse";
import type { LoadStage } from "../../core/stream/loadStages";
import { buildTransferList } from "../decode/transfer";
import {
  TileDependencyAuthorizationError,
  type DecodeTileRequest,
  type DecodedTileContent,
  type DecodeWorkerPoolHandle,
  type PreparedTileset,
  type TextureCapabilities,
} from "../decode/types";
import type { MeshTilePages } from "../meshPageData";
import { checkGoogleTileSession } from "../googleTileTransport";
import {
  fetchTilesetRequest,
  resolveTilesetRequestUrl,
  TilesetRequestError,
  type TilesetRequestPolicy,
} from "../requestPolicy";
import { SPLAT_TUPLE_FLOATS, type SplatTilePages } from "../splatPageData";
import { MAX_SUBTREE_BYTES, type ParsedSubtree } from "../subtree";
import {
  readTilesetDocumentBytes,
  TilesetUnsupportedError,
  TilesetValidationError,
  type GeometricErrorScale,
  type TileContentReference,
  type TilesetContentFetch,
  type TilesetFetch,
  type TilesetTile,
} from "../tilesetSource";
import { MAX_TILESET_CONTENT_BYTES } from "../tilesetLimits";
import {
  externalOrigin,
  packedDocumentBytes,
  type DocumentOrigin,
  type DocumentSubtree,
  type TilesetDocument,
} from "./tilesetDocuments";

export type TilesetPointTile = {
  readonly key: string;
  readonly id: string;
  readonly depth: number;
  readonly member: string;
  readonly data: PointTileData;
};

export type TilesetPageTile = {
  readonly points?: readonly TilesetPointTile[];
  readonly mesh?: MeshTilePages;
  readonly splat?: SplatTilePages;
  readonly ignoredExtensions?: readonly string[];
  readonly copyright?: readonly string[];
  readonly attributions?: readonly Attribution[];
  readonly bytes: number;
};

export type TilesetContentSlot = {
  readonly id: string;
  readonly document: TilesetDocument;
  readonly tile: TilesetTile;
  readonly reference: TileContentReference;
  readonly externalId: string;
};

export type TilesetSlotRecord = {
  readonly bytes: number;
  readonly triangles: number;
  readonly splats: number;
  readonly points: number;
  readonly page?: TilesetPageTile;
  readonly unsupportedMetadata?: DecodedTileContent["unsupportedMetadata"];
  readonly external?: {
    readonly packet: PreparedTileset;
    readonly origin: DocumentOrigin;
    readonly path: string;
  };
};

export type TilesetSubtreeRecord = {
  readonly id: string;
  readonly parsed: ParsedSubtree;
  readonly bytes: number;
};

type StageOptions = {
  readonly member?: string;
  readonly revision: string;
  readonly pickMetadata?: boolean;
  readonly workers: DecodeWorkerPoolHandle;
  readonly tilesetToScene: readonly number[];
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly textureCapabilities?: () => TextureCapabilities;
  readonly eye: () => Vec3 | undefined;
  readonly wasm?: DecodeTileRequest["wasm"];
  readonly fetchTileset?: TilesetFetch;
  readonly fetchContent?: TilesetContentFetch;
  readonly fetchSubtree?: TilesetContentFetch;
  readonly policy: () => TilesetRequestPolicy;
  readonly onUnauthorized: (key: string) => void;
};

const schedulingOrigin = (reference: string, base: string): string => {
  try {
    return new URL(reference, base).origin;
  } catch {
    return new URL(base).origin;
  }
};

const readBody = async <T>(
  path: string,
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TilesetValidationError) throw error;
    if (error instanceof SyntaxError)
      throw new TilesetValidationError(path, "response is not valid JSON");
    throw new TileTransportError("3D Tiles response body could not be read");
  }
};

const authStatus = (status: number) => status === 401 || status === 403;

const responseBytes = (
  response: BufferedResponse,
  signal: AbortSignal,
  path: string,
  maximumBytes = MAX_TILESET_CONTENT_BYTES,
) =>
  readMemoryResponse(response, undefined, signal, {
    maximumBytes,
    error: () =>
      new TilesetValidationError(
        path,
        `content exceeds the ${maximumBytes}-byte limit`,
      ),
  });

export const createTilesetStages = (options: StageOptions) => {
  const model = Array.from(
    options.tilesetToScene,
  ) as DecodeTileRequest["tilesetToScene"];
  const errorScale = options.geometricErrorScale ?? "maximum";

  const send = async (request: DecodeTileRequest, signal: AbortSignal) => {
    signal.throwIfAborted();
    const job = options.workers.decode(request);
    signal.addEventListener("abort", job.cancel, { once: true });
    try {
      return await job.promise;
    } finally {
      signal.removeEventListener("abort", job.cancel);
    }
  };

  const request = (
    content: ArrayBuffer,
    url: string,
    placement = model,
  ): DecodeTileRequest => ({
    content,
    contentUrl: url,
    requestPolicy: options.policy(),
    revision: options.revision,
    pickMetadata: options.pickMetadata,
    accumulatedTransform: placement,
    tilesetToScene: model,
    textureCapabilities: options.textureCapabilities?.() ?? {
      capabilityKey: "webgpu-rgba",
      compressedFormats: [],
    },
    wasm: options.wasm,
  });

  const load = async <
    T extends {
      readonly ok: boolean;
      readonly status: number;
      readonly body?: ReadableStream<Uint8Array> | null;
      arrayBuffer?(): Promise<ArrayBuffer>;
      readonly headers?: BufferedResponse["headers"];
    },
  >(
    key: string,
    url: string,
    label: string,
    fetcher: (url: string, init: RequestInit) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> => {
    const usedPolicy = options.policy();
    const response = await fetchTilesetRequest(
      usedPolicy,
      url,
      fetcher,
      signal,
    ).catch((error: unknown) => {
      if (error instanceof TilesetRequestError && error.kind === "network") {
        throw new TileTransportError(label + " request failed");
      }
      throw error;
    });
    if (!response.ok) {
      if (usedPolicy.provider === "google-maps" && response.arrayBuffer)
        await checkGoogleTileSession(
          url,
          response as BufferedResponse & { status: number },
          signal,
        );
      void response.body?.cancel().catch(() => {});
      if (authStatus(response.status)) {
        if (usedPolicy !== options.policy())
          return load(key, url, label, fetcher, signal);
        options.onUnauthorized(key);
      }
      throw new TileResponseError(label, response.status);
    }
    return response;
  };

  const canStart = () => options.workers.hasCapacity?.() ?? true;

  const stages = {
    root(key: string, url: string): LoadStage<PreparedTileset> {
      return {
        lane: "network",
        url,
        async run(signal) {
          const reader = options.fetchTileset ?? globalThis.fetch;
          const response = await load(
            key,
            url,
            "3D tileset",
            (href, init) => reader(href, { ...init, signal }),
            signal,
          );
          if (!response.body && typeof response.arrayBuffer !== "function")
            throw new TilesetValidationError(
              "tileset",
              "response must provide bytes",
            );
          const content = await readBody("tileset", signal, () =>
            readTilesetDocumentBytes(response, signal),
          );
          return {
            next: {
              lane: "decode",
              canStart,
              async run(signal) {
                const { tileset } = await send(
                  {
                    ...request(content, url),
                    prepareTileset: {
                      documentUrl: url,
                      geometricErrorScale: errorScale,
                    },
                  },
                  signal,
                );
                if (!tileset)
                  throw new Error("The worker did not prepare the tileset");
                return { value: tileset };
              },
            },
          };
        },
      };
    },
    content(
      key: string,
      slot: TilesetContentSlot,
    ): LoadStage<TilesetSlotRecord> {
      const { id, document, tile, reference, externalId } = slot;
      return {
        lane: "network",
        url: schedulingOrigin(reference.uri, document.url),
        async run(signal) {
          const url = resolveTilesetRequestUrl(
            options.policy(),
            reference.uri,
            document.url,
            reference.path,
          );
          const fetcher = options.fetchContent ?? globalThis.fetch;
          const response = await load(
            key,
            url,
            "3D tile",
            (href, init) => fetcher(href, { ...init, signal }),
            signal,
          );
          const content = await readBody(reference.path, signal, () =>
            responseBytes(response, signal, reference.path),
          );
          return {
            next: {
              lane: "decode",
              canStart,
              async run(signal) {
                const depth = tile.id.split("/").length - 1;
                const pending = request(
                  content,
                  url,
                  Array.from(
                    tile.worldTransform,
                  ) as DecodeTileRequest["accumulatedTransform"],
                );
                const result = await send(
                  {
                    ...pending,
                    gltfUpAxis: document.packet.asset.gltfUpAxis,
                    gaussianColorSpaces: ["srgb_rec709_display"],
                    stageTilesetContent: {
                      path: reference.path,
                      external: {
                        documentUrl: url,
                        idPrefix: externalId,
                        parentTransform: tile.worldTransform,
                        inheritedRefine: tile.refine,
                        geometricErrorScale: errorScale,
                      },
                    },
                    prepareMeshPages: { id, depth },
                    prepareSplatPages: {
                      id,
                      depth,
                      eye: options.eye() ?? [0, 0, 0],
                    },
                  },
                  signal,
                ).catch((error: unknown) => {
                  if (error instanceof TileDependencyAuthorizationError) {
                    if (pending.requestPolicy !== options.policy())
                      return undefined;
                    options.onUnauthorized(key);
                  }
                  throw error;
                });
                if (!result) return { next: stages.content(key, slot) };
                if (result.tileset && tile.implicitAddress)
                  throw new TilesetUnsupportedError(
                    "implicit tile external tileset content",
                    reference.path,
                  );
                if (result.tileset)
                  return {
                    value: {
                      bytes: packedDocumentBytes(result.tileset),
                      triangles: 0,
                      splats: 0,
                      points: 0,
                      external: {
                        packet: result.tileset,
                        origin: externalOrigin(document, url, reference.path),
                        path: reference.path,
                      },
                    },
                  };
                const splat = result.splatPages?.pages.length
                  ? result.splatPages
                  : undefined;
                const mesh = result.meshPages;
                const pointTiles = result.primitives.flatMap(
                  (primitive, index) =>
                    primitive.kind === "points"
                      ? [
                          {
                            id,
                            depth,
                            member: options.member ?? "",
                            key: id + "/@point" + index,
                            data: primitive,
                          },
                        ]
                      : [],
                );
                if (!splat && !mesh && !pointTiles.length)
                  throw new TilesetValidationError(
                    reference.path,
                    "tile contains no supported geometry",
                  );
                const triangles =
                  mesh?.primitives.reduce(
                    (total, primitive) => total + primitive.indices.length / 3,
                    0,
                  ) ?? 0;
                const splats =
                  splat?.pages.reduce(
                    (total, page) =>
                      total + page.tuples.length / SPLAT_TUPLE_FLOATS,
                    0,
                  ) ?? 0;
                const points = pointTiles.reduce(
                  (total, tile) => total + tile.data.pointCount,
                  0,
                );
                const ignoredExtensions = result.ignoredExtensions;
                const google = options.policy().provider === "google-maps";
                const contentCopyright = copyrightNames(result.copyright);
                const copyright = google
                  ? [
                      ...new Set([
                        ...copyrightNames(document.packet.asset.copyright),
                        ...contentCopyright,
                      ]),
                    ]
                  : [];
                const attributions = google
                  ? undefined
                  : contentCopyright.length
                    ? [
                        ...(document.attributions ?? []),
                        ...contentCopyright.map((text) => ({ text })),
                      ]
                    : document.attributions;
                const bytes =
                  pointTiles.reduce(
                    (total, tile) =>
                      total +
                      tileBytes(tile.data) +
                      featureBuffers(tile.data.features).reduce(
                        (size, buffer) => size + buffer.byteLength,
                        0,
                      ),
                    0,
                  ) +
                  (result.metadataObjectBytes ?? 0) +
                  (google ? copyright : contentCopyright).reduce(
                    (total, name) => total + name.length * 2,
                    0,
                  ) +
                  (ignoredExtensions?.reduce(
                    (total, name) => total + name.length * 2,
                    0,
                  ) ?? 0) +
                  buildTransferList({
                    primitives:
                      splat?.appearance.sources.map(
                        ({ primitive }) => primitive,
                      ) ?? [],
                    meshPages: mesh,
                    splatPages: splat,
                  }).reduce((total, buffer) => total + buffer.byteLength, 0);
                return {
                  value: {
                    triangles,
                    splats,
                    points,
                    bytes,
                    unsupportedMetadata: result.unsupportedMetadata,
                    page: {
                      mesh,
                      splat,
                      bytes,
                      ignoredExtensions,
                      copyright,
                      attributions,
                      ...(pointTiles.length ? { points: pointTiles } : {}),
                    },
                  },
                };
              },
            },
          };
        },
      };
    },
    subtree(
      key: string,
      data: DocumentSubtree,
    ): LoadStage<TilesetSubtreeRecord> {
      const { document, descriptor, id } = data;
      return {
        lane: "network",
        url: schedulingOrigin(data.url, document.url),
        async run(signal) {
          const path = descriptor.subtreePath;
          const url = resolveTilesetRequestUrl(
            options.policy(),
            data.url,
            document.url,
            path,
          );
          const fetcher = options.fetchSubtree ?? globalThis.fetch;
          const response = await load(
            key,
            url,
            "3D Tiles subtree",
            (href, init) => fetcher(href, { ...init, signal }),
            signal,
          );
          const content = await readBody(path, signal, () =>
            responseBytes(response, signal, path, MAX_SUBTREE_BYTES),
          );
          return {
            next: {
              lane: "decode",
              canStart,
              async run(signal) {
                const pending = request(content, url);
                const result = await send(
                  {
                    ...pending,
                    prepareSubtree: {
                      scheme: descriptor.subdivisionScheme,
                      levels: descriptor.subtreeLevels,
                      contentCount: descriptor.contentTemplates.length,
                      schema: descriptor.metadataSchema,
                    },
                  },
                  signal,
                ).catch((error: unknown) => {
                  if (error instanceof TileDependencyAuthorizationError) {
                    if (pending.requestPolicy !== options.policy())
                      return undefined;
                    options.onUnauthorized(key);
                  }
                  throw error;
                });
                if (!result) return { next: stages.subtree(key, data) };
                const { subtree } = result;
                if (!subtree)
                  throw new Error("The worker did not prepare the subtree");
                return {
                  value: { id, parsed: subtree, bytes: subtree.byteLength },
                };
              },
            },
          };
        },
      };
    },
  };
  return stages;
};

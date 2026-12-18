import { placePages } from "./pagePlacement";
import type { RequestTransportInit } from "../../core/stream/requestPolicy";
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
import {
  fetchTilesetResponse,
  resolveTilesetRequestUrl,
  type TilesetRequestPolicy,
} from "../requestPolicy";
import {
  splatTileCount,
  type HarmonicDegree,
  type SplatTilePages,
} from "../splatPageData";
import { MAX_SUBTREE_BYTES, type ParsedSubtree } from "../subtree";
import {
  readTilesetDocumentBytes,
  TilesetUnsupportedError,
  TilesetValidationError,
  type GeometricErrorScale,
  type TileContentReference,
  type TilesetContentFetch,
  type TilesetFetch,
  type TilesetFetchResponse,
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

type PointTile = Readonly<{
  key: string;
  id: string;
  depth: number;
  member: string;
  data: PointTileData;
}>;

export type TilesetPageTile = {
  readonly points?: readonly PointTile[];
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
  readonly verticalOffset?: () => number;
  readonly member?: string;
  readonly revision: string;
  readonly pickMetadata?: boolean;
  readonly workers: DecodeWorkerPoolHandle;
  readonly tilesetToScene: readonly number[];
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly textureCapabilities?: () => TextureCapabilities | undefined;
  readonly eye: () => Vec3 | undefined;
  readonly splatCoverageCutoff: number;
  readonly splatHarmonicDegree?: HarmonicDegree;
  readonly wasm?: DecodeTileRequest["wasm"];
  readonly fetchTileset?: TilesetFetch;
  readonly fetchContent?: TilesetContentFetch;
  readonly fetchSubtree?: TilesetContentFetch;
  readonly policy: () => TilesetRequestPolicy;
  readonly onUnauthorized: (key: string) => void;
};

const RGBA_CAPABILITIES: TextureCapabilities = {
  capabilityKey: "webgpu-rgba",
  compressedFormats: [],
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
    textureCapabilities: textureSupport() ?? RGBA_CAPABILITIES,
    wasm: options.wasm,
  });

  const load = async <T extends TilesetFetchResponse>(
    key: string,
    url: string,
    label: string,
    decoder: (
      resourceUrl: string,
      init: RequestTransportInit & { readonly signal: AbortSignal },
    ) => Promise<T>,
    signal: AbortSignal,
    requested: (resourceUrl: string) => void,
  ): Promise<T> => {
    const usedPolicy = options.policy();
    try {
      return await fetchTilesetResponse(usedPolicy, url, label, signal, {
        fetcher: (href, init) => {
          requested(href);
          return decoder(href, { ...init, signal });
        },
      });
    } catch (cause) {
      if (cause instanceof TileResponseError && authStatus(cause.status)) {
        if (usedPolicy !== options.policy())
          return load(key, url, label, decoder, signal, requested);
        options.onUnauthorized(key);
      }
      throw cause;
    }
  };

  const canStart = () => options.workers.hasCapacity?.() ?? true;
  const textureSupport = () =>
    options.textureCapabilities
      ? options.textureCapabilities()
      : RGBA_CAPABILITIES;
  // Only image-bearing content depends on device format support.
  const canDecodeTextures = () => textureSupport() !== undefined && canStart();

  const stages = {
    root(key: string, url: string): LoadStage<PreparedTileset> {
      return {
        lane: "network",
        url,
        async run(abortSignal, requested) {
          const reader = options.fetchTileset ?? globalThis.fetch;
          const response = await load(
            key,
            url,
            "3D tileset",
            reader,
            abortSignal,
            requested,
          );
          if (!response.body && typeof response.arrayBuffer !== "function")
            throw new TilesetValidationError(
              "tileset",
              "response must provide bytes",
            );
          const content = await readBody("tileset", abortSignal, () =>
            readTilesetDocumentBytes(response, abortSignal),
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
        async run(abortSignal, requested) {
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
            fetcher,
            abortSignal,
            requested,
          );
          const content = await readBody(reference.path, abortSignal, () =>
            responseBytes(response, abortSignal, reference.path),
          );
          return {
            next: {
              lane: "decode",
              canStart: canDecodeTextures,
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
                      coverageCutoff: options.splatCoverageCutoff,
                      harmonicDegree: options.splatHarmonicDegree,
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
                const gaussians = splat ? splatTileCount(splat) : 0;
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
                    splats: gaussians,
                    points,
                    bytes,
                    unsupportedMetadata: result.unsupportedMetadata,
                    page: placePages(
                      {
                        mesh,
                        splat,
                        bytes,
                        ignoredExtensions,
                        copyright,
                        attributions,
                        ...(pointTiles.length ? { points: pointTiles } : {}),
                      },
                      options.verticalOffset ?? (() => 0),
                    ),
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
        async run(abortSignal, requested) {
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
            fetcher,
            abortSignal,
            requested,
          );
          const content = await readBody(path, abortSignal, () =>
            responseBytes(response, abortSignal, path, MAX_SUBTREE_BYTES),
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

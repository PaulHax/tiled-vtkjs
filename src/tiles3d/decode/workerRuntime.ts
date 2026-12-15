import { loadSubtree } from "../subtree";
import { readMemoryResponse } from "../../core/memoryResponse";
import {
  retryTileRequest,
  TileAttemptsExhausted,
} from "../../core/retryPolicy";
import {
  fetchTilesetResponse,
  resolveTilesetRequestUrl,
} from "../requestPolicy";
import {
  meshTexturePreparationBytes,
  packMeshPages,
  MESH_VERTEX_STRIDE,
} from "../meshPageData";
import {
  harmonicsPerSplat,
  packSplatPages,
  relightSplatPages,
  type HarmonicDegree,
} from "../splatPageData";
import { packTileset } from "../packedTileset";
import {
  stageTilesetContent,
  unpackTilesetDocument,
} from "./stagedTilesetContent";
import { placeTileset } from "../selection/tilesetTree";
import { inspectTilesetInWorker } from "../inspectTilesetWorker";
import {
  parseTileset,
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";
import type {
  DecodeTileRequest,
  DecodedGaussianPrimitive,
  DecodedTileContent,
  PrepareTilesetRequest,
} from "./types";
import { decodeTileContent } from "./decoder";
import { decodeStagedGeometry } from "./decodeStagedGeometry";
import {
  TileDecodeError,
  TileDependencyAuthorizationError,
  TileUnsupportedExtensionError,
  TileUnsupportedGaussianProfileError,
} from "./types";
import { buildTransferList } from "./transfer";
import { ResourcePolicyError } from "../../core/memoryResources";
import type {
  DecodeWorkerErrorMessage,
  DecodeWorkerRequestMessage,
  DecodeMemoryResponseMessage,
} from "./pool";

type ClassicWorkerScope = {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

const errorMessage = (
  message: DecodeWorkerRequestMessage,
  error: unknown,
): DecodeWorkerErrorMessage => ({
  kind: "error",
  jobId: message.jobId,
  error:
    error instanceof ResourcePolicyError
      ? {
          name: error.name,
          message: error.message,
          domain: error.domain,
          requestedBytes: error.requestedBytes,
          limitBytes: error.limitBytes,
          retryable: error.retryable,
          operationBytes: error.operationBytes,
        }
      : error instanceof TileDecodeError
        ? {
            name: error.name,
            message: error.message,
            tileUri: error.tileUri,
            stage: error.stage,
            reason: error.reason,
            ...(error instanceof TileDependencyAuthorizationError
              ? { dependencyStatus: error.status }
              : {}),
            ...(error instanceof TileUnsupportedExtensionError
              ? { extension: error.extension }
              : {}),
            ...(error instanceof TileUnsupportedGaussianProfileError
              ? { property: error.property, value: error.value }
              : {}),
          }
        : error instanceof TilesetValidationError
          ? {
              name: error.name,
              message: error.message,
              path: error.path,
              reason: error.reason,
            }
          : error instanceof TilesetUnsupportedError
            ? {
                name: error.name,
                message: error.message,
                path: error.path,
                feature: error.feature,
              }
            : {
                name: error instanceof Error ? error.name : "Error",
                message: error instanceof Error ? error.message : String(error),
                ...(error instanceof TileAttemptsExhausted
                  ? {
                      exhausted: {
                        attempts: error.attempts,
                        detail: error.detail,
                      },
                    }
                  : {}),
              },
});

const prepareDocument = async (
  request: DecodeTileRequest,
  prepare: PrepareTilesetRequest,
  document: unknown,
  reserveMemory?: (bytes: number) => Promise<void>,
): Promise<DecodedTileContent> => {
  const source = parseTileset(document, prepare);
  await reserveMemory?.(source.tileById.size * 2048);
  const placed =
    prepare.place === false || source.root.implicitTiling
      ? undefined
      : placeTileset(
          source.root,
          source.tileById.size,
          request.tilesetToScene,
          prepare.geometricErrorScale,
        );
  return {
    primitives: [],
    origin: [0, 0, 0],
    byteEstimate: { geometry: 0, textures: 0 },
    tileset: packTileset(source, placed),
  };
};

const readSubtreeBuffer = async (
  request: DecodeTileRequest,
  uri: string,
  length: number,
  path: string,
): Promise<ArrayBuffer> => {
  const policy = request.requestPolicy;
  if (!policy)
    throw new TilesetValidationError(
      path,
      "external buffer requires a request policy",
    );
  const url = resolveTilesetRequestUrl(policy, uri, request.contentUrl, path);
  return retryTileRequest("3D Tiles subtree buffer", async (signal) => {
    const reply = await fetchTilesetResponse(
      policy,
      url,
      "3D Tiles subtree buffer",
      signal,
      {
        authorizationError: (status) =>
          new TileDependencyAuthorizationError("subtree", status),
      },
    );
    return readMemoryResponse(reply, undefined, signal, {
      maximumBytes: length,
      error: () =>
        new TilesetValidationError(
          path,
          "external buffer exceeds its declared length",
        ),
    });
  });
};

export const installDecodeWorker = (scope: ClassicWorkerScope): void => {
  let nextReservation = 1;
  const reservations = new Map<
    number,
    { resolve(): void; reject(error: unknown): void }
  >();
  scope.onmessage = (event) => {
    const value = event.data;
    if (
      value &&
      typeof value === "object" &&
      "kind" in value &&
      value.kind === "memory-response"
    ) {
      const response = value as DecodeMemoryResponseMessage;
      const pending = reservations.get(response.requestId);
      reservations.delete(response.requestId);
      if (response.error)
        pending?.reject(
          new ResourcePolicyError(
            response.error.domain,
            response.error.requestedBytes,
            response.error.limitBytes,
            response.error.retryable,
            response.error.operationBytes,
          ),
        );
      else pending?.resolve();
      return;
    }
    if (
      !value ||
      typeof value !== "object" ||
      !("kind" in value) ||
      value.kind !== "decode" ||
      !("jobId" in value) ||
      typeof value.jobId !== "number" ||
      !("request" in value)
    ) {
      return;
    }
    const message = value as DecodeWorkerRequestMessage;
    const inspect = message.request.inspectTileset;
    if (inspect) {
      void inspectTilesetInWorker(inspect.url)
        .then((inspection) => {
          const result: DecodedTileContent = {
            inspection,
            primitives: [],
            origin: [0, 0, 0],
            byteEstimate: { geometry: 0, textures: 0 },
          };
          scope.postMessage({ kind: "complete", jobId: message.jobId, result });
        })
        .catch((error: unknown) =>
          scope.postMessage(errorMessage(message, error)),
        );
      return;
    }
    let claimedBytes = message.request.content.byteLength * 2;
    const reserveMemory = message.managedMemory
      ? async (bytes: number): Promise<void> => {
          claimedBytes += bytes;
          const requestId = nextReservation++;
          await new Promise<void>((resolve, reject) => {
            reservations.set(requestId, { resolve, reject });
            scope.postMessage({
              kind: "memory-request",
              jobId: message.jobId,
              requestId,
              bytes: claimedBytes,
            });
          });
        }
      : undefined;
    const request = message.request;
    const {
      prepareSubtree,
      prepareTileset,
      stageTilesetContent: staged,
      relightSplatPages: relight,
    } = request;
    const run: Promise<DecodedTileContent> = prepareSubtree
      ? loadSubtree(
          request.content,
          prepareSubtree,
          (uri, length, path) => readSubtreeBuffer(request, uri, length, path),
          reserveMemory,
        ).then((subtree) => ({
          primitives: [],
          origin: [0, 0, 0],
          byteEstimate: { geometry: 0, textures: 0 },
          subtree,
        }))
      : prepareTileset
        ? Promise.resolve().then(async () =>
            prepareDocument(
              request,
              prepareTileset,
              await unpackTilesetDocument(request.content, reserveMemory),
              reserveMemory,
            ),
          )
        : relight
          ? Promise.resolve().then(() => {
              const splatColors = relightSplatPages(
                relight.sources,
                relight.eye,
              );
              return {
                primitives: [],
                origin: [0, 0, 0],
                byteEstimate: { geometry: 0, textures: 0 },
                splatColors,
              };
            })
          : staged
            ? stageTilesetContent(
                request.content,
                staged.path,
                reserveMemory,
              ).then((payload) =>
                payload.kind === "tileset"
                  ? prepareDocument(
                      request,
                      staged.external,
                      payload.document,
                      reserveMemory,
                    )
                  : decodeStagedGeometry(request, payload, staged.path, {
                      reserveMemory,
                    }),
              )
            : decodeTileContent(request, { reserveMemory });
    void run
      .then(async (result) => {
        const prepare = message.request.prepareSplatPages;
        if (prepare) {
          const splats = result.primitives.filter(
            (primitive): primitive is DecodedGaussianPrimitive =>
              primitive.kind === "gaussian",
          );
          const degreeLimit = prepare.harmonicDegree ?? 0;
          const bytes = splats.reduce(
            (total, meshPrimitive) =>
              total +
              (meshPrimitive.positions.length / 3) *
                (64 +
                  harmonicsPerSplat(
                    Math.min(
                      meshPrimitive.harmonicDegree,
                      degreeLimit,
                    ) as HarmonicDegree,
                  )),
            0,
          );
          if (bytes) await reserveMemory?.(bytes);
          result.splatPages = packSplatPages(splats, prepare);
          result.byteEstimate.geometry += bytes;
        }
        if (message.request.prepareMeshPages) {
          const meshes = result.primitives.filter(
            (primitive) => primitive.kind === "mesh",
          );
          const bytes = meshes.reduce(
            (total, mesh) =>
              total +
              (mesh.positions.length / 3) * MESH_VERTEX_STRIDE +
              (mesh.indices?.length ?? mesh.positions.length / 3) * 4,
            0,
          );
          if (bytes) {
            const textureBytes = meshTexturePreparationBytes(meshes);
            await reserveMemory?.(bytes + textureBytes);
            result.meshPages = packMeshPages(
              meshes,
              result.origin,
              message.request.prepareMeshPages,
            );
            result.primitives = result.primitives.filter(
              (meshPrimitive) => meshPrimitive.kind !== "mesh",
            );
            result.byteEstimate.geometry += bytes;
            result.byteEstimate.textures += textureBytes;
          }
        }
        scope.postMessage(
          {
            kind: "complete",
            jobId: message.jobId,
            result,
          },
          buildTransferList(result),
        );
      })
      .catch((error: unknown) =>
        scope.postMessage(errorMessage(message, error)),
      );
  };
};

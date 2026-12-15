import {
  retryTileRequest,
  TileAttemptsExhausted,
} from "../../core/retryPolicy";
import { GoogleTileSessionExpiredError } from "../googleTileTransport";
import { TilesetRequestError } from "../requestPolicy";
import { parse } from "@loaders.gl/core";
import { GLTFLoader } from "@loaders.gl/gltf";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
  parseTilesetDocument,
  readTilesetDocumentBytes,
} from "../tilesetSource";
import { translatedMatrix } from "../../core/mat4";
import { multiplyMat4 } from "../rtc";
import { repairMeshoptFallbackOffsets } from "./meshoptFallback";
import { readStructuralMetadata } from "./metadataTables";
import { ResourcePolicyError } from "../../core/memoryResources";
import { GAUSSIAN_EXTENSION, gaussianProfileFor } from "./gaussian";
import { spzProfileFor, SPZ_EXTENSION } from "./spz";
import type {
  DecodeTileRequest,
  DecodedPrimitive,
  DecodedTileContent,
} from "./types";
import {
  REQUIRED_EXTENSION_ALLOWLIST,
  SUPPORTED_OPTIONAL_GLTF_EXTENSIONS,
} from "./supportedGltfExtensions";
import {
  TileDecodeError,
  TileUnsupportedExtensionError,
  TileUnsupportedGaussianProfileError,
} from "./types";
import {
  decodeDataUri,
  dependencyAllowlist,
  dependencyUrl,
  fetchDependencyResponse,
  fetchManagedDependency,
  wasmModules,
} from "./gltfDependencies";
import { materialFor } from "./gltfMaterials";
import {
  actualBytes,
  checkedGeometryBytes,
  estimatePrimitiveMemory,
  sceneInstanceBytes,
} from "./gltfMemory";
import {
  applySceneRtc,
  commonOrigin,
  gltfRtcCenter,
  gltfUpAxisTransform,
  rebasePositions,
} from "./gltfSceneRtc";
import { copyArrayBuffer } from "./gltfTextures";
import {
  COMPONENT_BYTES,
  COMPONENTS,
  type DecodeContext,
  type DecodeDiagnosticsAccumulator,
  decodeSource,
  type DecodeTileOptions,
  GLB_JSON_CHUNK,
  GLB_MAGIC,
  type GltfJson,
  hasExtension,
  monotonicNow,
  type ParsedGltf,
  requireIndex,
} from "./gltfTypes";

const validateRequiredExtensions = (json: GltfJson, tileUri: string): void => {
  if (json.extensionsRequired === undefined) return;
  if (
    !Array.isArray(json.extensionsRequired) ||
    json.extensionsRequired.some(
      (extension) => typeof extension !== "string" || extension.length === 0,
    )
  ) {
    throw new TileDecodeError(
      tileUri,
      "profile",
      "extensionsRequired must contain non-empty strings",
    );
  }
  for (const extension of json.extensionsRequired) {
    if (!REQUIRED_EXTENSION_ALLOWLIST.has(extension)) {
      throw new TileUnsupportedExtensionError(tileUri, extension);
    }
  }
};

const contentJson = (content: ArrayBuffer): GltfJson => {
  if (content.byteLength < 4) throw new Error("glTF content is truncated");
  const view = new DataView(content);
  let jsonBytes: Uint8Array;
  if (view.getUint32(0, true) === GLB_MAGIC) {
    if (
      content.byteLength < 20 ||
      view.getUint32(4, true) !== 2 ||
      view.getUint32(12, true) + 20 > content.byteLength ||
      view.getUint32(16, true) !== GLB_JSON_CHUNK
    ) {
      throw new Error("GLB header or JSON chunk is invalid");
    }
    jsonBytes = new Uint8Array(content, 20, view.getUint32(12, true));
  } else {
    jsonBytes = new Uint8Array(content);
  }
  let text = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
  while (text.endsWith("\0") || text.endsWith(" ")) text = text.slice(0, -1);
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("glTF JSON root must be an object");
  }
  return parsed as GltfJson;
};

const decodeTileContentInner = async (
  request: DecodeTileRequest,
  options: DecodeTileOptions = {},
): Promise<DecodedTileContent> => {
  const now = options.now ?? monotonicNow;
  const decodeStarted = now();
  const diagnostics: DecodeDiagnosticsAccumulator = {
    basisRuntimeInitializationMs: 0,
    basisTranscodeMs: 0,
    basisTranscodeSamplesMs: [],
    basisTextures: 0,
    basisTarget: null,
  };
  // Repaired before anything reads it, so the JSON validated here and the
  // bytes handed to the parser describe the same buffer layout.
  const content = repairMeshoptFallbackOffsets(request.content);
  const originalJson = contentJson(content);
  const source = decodeSource(request);
  const copyright = originalJson.asset?.copyright;
  if (
    request.requestPolicy?.provider === "google-maps" &&
    typeof copyright === "string" &&
    copyright.length > 4096
  )
    throw new TileDecodeError(
      source,
      "profile",
      "asset.copyright exceeds the text limit",
    );
  validateRequiredExtensions(originalJson, source);
  const usedExtensions = originalJson.extensionsUsed ?? [];
  if (
    !Array.isArray(usedExtensions) ||
    usedExtensions.some(
      (extension) => typeof extension !== "string" || extension.length === 0,
    )
  ) {
    throw new TileDecodeError(
      source,
      "profile",
      "extensionsUsed must contain non-empty strings",
    );
  }
  const ignoredExtensions = [
    ...new Set(
      usedExtensions.filter(
        (extension) => !SUPPORTED_OPTIONAL_GLTF_EXTENSIONS.has(extension),
      ),
    ),
  ].sort();
  await options.reserveMemory?.(0);
  const colorSpaces = request.gaussianColorSpaces;
  let peakScratchBytes = 0;
  const instanceBytes =
    options.reserveMemory || colorSpaces
      ? sceneInstanceBytes(originalJson, (primitive) => {
          const extension = primitive.extensions?.[GAUSSIAN_EXTENSION] as
            | { extensions?: Record<string, unknown> }
            | undefined;
          if (colorSpaces && extension !== undefined) {
            const profile =
              extension?.extensions?.[SPZ_EXTENSION] !== undefined
                ? spzProfileFor(extension, source)
                : gaussianProfileFor(extension, source);
            if (!colorSpaces.includes(profile.colorSpace))
              throw new TileUnsupportedGaussianProfileError(
                source,
                "colorSpace",
                profile.colorSpace,
              );
          }
          if (!options.reserveMemory) return 0;
          const { retainedBytes, scratchBytes } = estimatePrimitiveMemory(
            primitive,
            originalJson,
          );
          // SPZ primitives decode serially while their outputs remain live.
          peakScratchBytes = Math.max(peakScratchBytes, scratchBytes);
          return checkedGeometryBytes(retainedBytes);
        })
      : 0;
  if (options.reserveMemory) {
    let geometry = 0;
    for (const [index, accessor] of (originalJson.accessors ?? []).entries()) {
      const components = COMPONENTS[accessor.type];
      const width = COMPONENT_BYTES[accessor.componentType];
      if (!Number.isSafeInteger(accessor.count) || accessor.count < 0)
        throw new Error(`glTF accessor ${index} has an invalid count`);
      if (!components || !width) continue;
      if (accessor.bufferView !== undefined) {
        const view = requireIndex(
          originalJson.bufferViews,
          accessor.bufferView,
          "bufferView",
        );
        const stride = view.byteStride ?? components * width;
        const end =
          (accessor.byteOffset ?? 0) +
          Math.max(0, accessor.count - 1) * stride +
          components * width;
        if (
          !Number.isSafeInteger(end) ||
          stride < components * width ||
          end > view.byteLength
        )
          throw new Error(`glTF accessor ${index} exceeds its buffer`);
      }
      geometry += accessor.count * components * 4 * 3;
    }
    geometry = checkedGeometryBytes(
      geometry + instanceBytes + peakScratchBytes,
    );
    await options.reserveMemory(geometry);
  }
  const allowedDependencies = dependencyAllowlist(request, originalJson);
  const needsDraco = hasExtension(originalJson, "KHR_draco_mesh_compression");
  const needsBasis = hasExtension(originalJson, "KHR_texture_basisu");
  if (needsDraco && !request.wasm?.draco && !options.modules?.draco3d) {
    throw new Error("Draco content requires injected wrapper and WASM URLs");
  }
  if (needsBasis && !request.wasm?.basis && !options.transcodeBasis) {
    throw new Error(
      "KTX2 content requires injected Basis encoder and WASM URLs",
    );
  }

  const modules = { ...wasmModules(request.wasm), ...options.modules };
  const dependencyJobs: Promise<Response>[] = [];
  const fetchDependency = (value: string): Promise<Response> => {
    const operation = (async (): Promise<Response> => {
      const embeddedCandidate = allowedDependencies.embedded.get(value);
      if (embeddedCandidate) {
        const embedded = decodeDataUri(embeddedCandidate)!;
        return new Response(copyArrayBuffer(embedded.bytes), { status: 200 });
      }
      if (decodeDataUri(value)) {
        throw new Error(
          "glTF parser requested an unauthorized embedded dependency",
        );
      }
      const requestedUrl = new URL(value, request.contentUrl).href;
      const canonicalUrl = allowedDependencies.external.get(requestedUrl);
      if (!canonicalUrl) {
        throw new Error("glTF parser requested an unauthorized dependency");
      }
      const data = await fetchManagedDependency(request, canonicalUrl, options);
      return new Response(data, { status: 200 });
    })();
    dependencyJobs.push(operation);
    return operation;
  };
  let parsed: ParsedGltf;
  try {
    parsed = (await parse(content.slice(0), GLTFLoader, {
      core: {
        worker: false,
        CDN: null,
        useLocalLibraries: true,
        baseUrl: request.contentUrl,
        fetch: fetchDependency,
      },
      modules,
      // Extract the stored index buffer; the authored glTF primitive mode still
      // determines its topology. Generating new Draco strips changes that buffer.
      draco: { topology: "triangle-list" },
      gltf: {
        normalize: false,
        loadBuffers: true,
        loadImages: false,
        decompressMeshes: true,
      },
    })) as unknown as ParsedGltf;
  } finally {
    await Promise.allSettled(dependencyJobs);
  }
  // loaders.gl normalizes material objects and currently drops the empty
  // KHR_materials_unlit marker. Material indices remain stable, so restore
  // that renderer-significant authored flag from the validated source JSON.
  for (
    let index = 0;
    index < (originalJson.materials?.length ?? 0);
    index += 1
  ) {
    if (
      originalJson.materials?.[index]?.extensions?.KHR_materials_unlit !==
      undefined
    ) {
      const material = parsed.json.materials?.[index];
      if (material) {
        material.extensions = { KHR_materials_unlit: {} };
      }
    }
  }

  let placement = multiplyMat4(
    request.tilesetToScene,
    request.accumulatedTransform,
  );
  if (options.featureRtcCenter)
    placement = translatedMatrix(placement, options.featureRtcCenter);
  const authoredRtc = gltfRtcCenter(originalJson, source);
  if (authoredRtc) placement = translatedMatrix(placement, authoredRtc);
  const sceneTransform = multiplyMat4(placement, gltfUpAxisTransform(request));
  const structural = request.pickMetadata
    ? originalJson.extensions?.EXT_structural_metadata
    : undefined;
  let metadata: ReturnType<typeof readStructuralMetadata> | undefined;
  if (structural !== undefined) {
    const schemaUri =
      structural && typeof structural === "object"
        ? Reflect.get(structural, "schemaUri")
        : undefined;
    let schema: unknown;
    if (schemaUri !== undefined) {
      const path = "extensions.EXT_structural_metadata.schemaUri";
      if (typeof schemaUri !== "string" || !schemaUri)
        throw new TilesetValidationError(path, "expected a schema URI");
      const url = dependencyUrl(request, schemaUri);
      const bytes = options.fetchDependency
        ? await options.fetchDependency(url)
        : await retryTileRequest("glTF metadata schema", async (signal) =>
            readTilesetDocumentBytes(
              await fetchDependencyResponse(request, url, signal),
              signal,
            ),
          );
      schema = parseTilesetDocument(bytes);
    }
    metadata = readStructuralMetadata(structural, schema, (index) => {
      const view = requireIndex(
        parsed.json.bufferViews,
        index,
        "metadata bufferView",
      );
      const buffer = requireIndex(
        parsed.buffers,
        view.buffer,
        "metadata buffer",
      );
      const offset = view.byteOffset ?? 0;
      const start = buffer.byteOffset + offset;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(view.byteLength) ||
        view.byteLength < 0 ||
        offset + view.byteLength > buffer.byteLength ||
        start + view.byteLength > buffer.arrayBuffer.byteLength
      )
        throw new TilesetValidationError(
          "extensions.EXT_structural_metadata",
          "buffer view exceeds its buffer",
        );
      return new Uint8Array(buffer.arrayBuffer, start, view.byteLength);
    });
  }
  const pending = await applySceneRtc(
    parsed,
    originalJson,
    sceneTransform,
    source,
    request.stageTilesetContent?.path ?? source,
    request.pickMetadata ? (metadata?.tables ?? []) : undefined,
    options.legacyBatch?.table,
  );
  const origin = commonOrigin(pending);
  const context: DecodeContext = {
    gltf: parsed,
    request,
    options,
    modules,
    diagnostics,
    textureCache: new Map(),
  };
  const results = await Promise.allSettled(
    pending.map(async (primitive) => {
      if (primitive.kind !== "mesh") return primitive;
      const { rtc, materialIndex, colors, features } = primitive;
      return {
        kind: "mesh" as const,
        ...(colors ? { colors } : {}),
        positions: rebasePositions(rtc, origin),
        ...(features ? { features } : {}),
        ...(rtc.normals ? { normals: rtc.normals } : {}),
        ...(rtc.uvs ? { uvs: rtc.uvs } : {}),
        ...(rtc.indices ? { indices: rtc.indices } : {}),
        material: await materialFor(materialIndex, rtc, context),
      };
    }),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  const primitives = results.map(
    (result) => (result as PromiseFulfilledResult<DecodedPrimitive>).value,
  );
  return {
    primitives,
    origin,
    byteEstimate: actualBytes(primitives),
    ...(metadata?.bytes || options.legacyBatch?.bytes
      ? {
          metadataObjectBytes:
            (metadata?.bytes ?? 0) + (options.legacyBatch?.bytes ?? 0),
        }
      : {}),
    ...(ignoredExtensions.length ? { ignoredExtensions } : {}),
    ...(typeof copyright === "string" && copyright.length <= 4096
      ? { copyright }
      : {}),
    diagnostics: {
      totalDecodeMs: Math.max(0, now() - decodeStarted),
      ...diagnostics,
    },
  };
};

export const decodeTileContent = async (
  request: DecodeTileRequest,
  options: DecodeTileOptions = {},
): Promise<DecodedTileContent> => {
  try {
    return await decodeTileContentInner(request, options);
  } catch (error) {
    if (
      error instanceof TileDecodeError ||
      error instanceof GoogleTileSessionExpiredError ||
      error instanceof TileAttemptsExhausted ||
      error instanceof ResourcePolicyError ||
      error instanceof TilesetUnsupportedError ||
      error instanceof TilesetValidationError
    )
      throw error;
    if (error instanceof TilesetRequestError) {
      throw new TileDecodeError(
        decodeSource(request),
        "profile",
        error.message,
      );
    }
    const managed =
      request.stageTilesetContent !== undefined ||
      request.requestPolicy !== undefined;
    const reason = managed
      ? "glTF parsing or decoding failed"
      : error instanceof Error
        ? error.message
        : String(error);
    throw new TileDecodeError(
      decodeSource(request),
      "decode",
      reason,
      managed ? undefined : { cause: error },
    );
  }
};

import {
  retryTileRequest,
  TileAttemptsExhausted,
} from "../../core/retryPolicy";
import { TileResponseError, TileTransportError } from "../../core/tileResponse";
import {
  checkGoogleTileSession,
  GoogleTileSessionExpiredError,
} from "../googleTileTransport";
import {
  fetchTilesetRequest,
  resolveTilesetRequestUrl,
  TilesetRequestError,
} from "../requestPolicy";
import { parse } from "@loaders.gl/core";
import { GLTFLoader } from "@loaders.gl/gltf";
import { BasisLoader } from "@loaders.gl/textures";
import { loadLibrary } from "@loaders.gl/worker-utils";
import { read as readKtx2 } from "ktx-parse";

import { orderTileForProgressiveDrawing } from "../../core/pointProgressiveOrder";
import { MAX_TILESET_CONTENT_BYTES } from "../tilesetLimits";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
  parseTilesetDocument,
  readTilesetDocumentBytes,
} from "../tilesetSource";
import { translatedMatrix, IDENTITY, type Mat4 } from "../../core/mat4";
import type { Vec3 } from "../../core/geometry";
import {
  flattenPrimitiveToRtc,
  flattenPointsToRtc,
  multiplyMat4,
  Y_UP_TO_Z_UP,
  type RtcPrimitiveResult,
} from "../rtc";
import { capabilityTarget, loadersBasisFormat } from "./capabilities";
import { repairMeshoptFallbackOffsets } from "./meshoptFallback";
import { collectContentBuffers } from "./transfer";
import { readLegacyFeatureIds, readMeshFeatures } from "./meshFeatures";
import { readStructuralMetadata } from "./metadataTables";
import type { FeatureTable, GeometryFeatureIds } from "../featureMetadata";
import { ResourcePolicyError } from "../../core/memoryResources";
import {
  decodeGaussian,
  GAUSSIAN_EXTENSION,
  gaussianProfileFor,
} from "./gaussian";
import {
  decodeSpzGaussian,
  spzProfileFor,
  estimateSpzMemory,
  SPZ_EXTENSION,
  SPLAT_OPACITY_EXTENSION,
} from "./spz";
import type {
  CompressedTextureFormat,
  DecodeTextureTarget,
  DecodeTileRequest,
  DecodedMaterial,
  DecodedGaussianPrimitive,
  DecodedPointPrimitive,
  DecodedPrimitive,
  DecodedTexture,
  DecodedTileContent,
  DecodeWasmUrls,
  SerializableMaterial,
  SerializableSampler,
} from "./types";
import {
  REQUIRED_EXTENSION_ALLOWLIST,
  SUPPORTED_OPTIONAL_GLTF_EXTENSIONS,
} from "./supportedGltfExtensions";
import {
  TileDecodeError,
  TileDependencyAuthorizationError,
  TileUnsupportedExtensionError,
  TileUnsupportedGaussianProfileError,
} from "./types";

type BasisMetadata = {
  width: number;
  height: number;
  levels: readonly { byteLength: number }[];
  orientation: string;
  srgb: boolean;
};

type BasisLevel = {
  width: number;
  height: number;
  data: Uint8Array;
  compressed: boolean;
};

type DecodeDiagnosticsAccumulator = {
  basisRuntimeInitializationMs: number;
  basisTranscodeMs: number;
  basisTranscodeSamplesMs: number[];
  basisTextures: number;
  basisTarget: DecodeTextureTarget | null;
};

const monotonicNow = (): number =>
  globalThis.performance?.now?.() ?? Date.now();

type BasisRuntimeProviderResult = {
  basisEncoder: unknown;
  initializedNow: boolean;
};

export type DecodeTileOptions = {
  readonly featureRtcCenter?: Vec3;
  readonly legacyBatch?: {
    readonly table: FeatureTable;
    readonly bytes: number;
  };
  /** Claim additional overlapping workspace/output before managed allocations. */
  reserveMemory?: (bytes: number) => Promise<void>;
  modules?: Record<string, unknown>;
  fetchDependency?: (url: string) => Promise<ArrayBuffer>;
  decodeRasterImage?: (
    data: Uint8Array,
    mimeType: string,
  ) => Promise<{ rgba: Uint8Array; width: number; height: number }>;
  transcodeBasis?: (
    data: Uint8Array,
    loadersFormat: "astc-4x4" | "bc7-m5" | "etc2" | "bc3" | "rgba32",
    metadata: BasisMetadata,
    modules: Record<string, unknown>,
  ) => Promise<BasisLevel[]>;
  /** Test/integration seam; production initializes loaders.gl's Basis runtime. */
  basisRuntimeProvider?: (
    modules: Record<string, unknown>,
  ) => Promise<BasisRuntimeProviderResult>;
  now?: () => number;
};

type ExpandedAccessor = {
  value: ArrayBufferView;
  count?: number;
  type?: string;
  componentType?: number;
};

type GltfAccessor = {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
  sparse?: unknown;
};

type GltfBufferView = {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
};

type GltfBuffer = {
  arrayBuffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
};

type GltfTextureInfo = {
  index: number;
  texCoord?: number;
};

type GltfMaterial = {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorFactor?: number[];
    baseColorTexture?: GltfTextureInfo;
    metallicFactor?: number;
    roughnessFactor?: number;
  };
  emissiveFactor?: number[];
  alphaMode?: string;
  alphaCutoff?: number;
  doubleSided?: boolean;
  extensions?: {
    KHR_materials_unlit?: Record<string, never>;
  };
};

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

type GltfPrimitive = {
  attributes: Record<string, number | ExpandedAccessor>;
  indices?: number | ExpandedAccessor;
  material?: number;
  mode?: number;
  extensions?: Record<string, unknown>;
  targets?: unknown;
};

type GltfMesh = {
  primitives: GltfPrimitive[];
};

type GltfNode = {
  mesh?: number;
  children?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  skin?: number;
};

type GltfScene = {
  nodes?: number[];
};

type GltfImage = {
  uri?: string;
  bufferView?: number;
  mimeType?: string;
};

type GltfTexture = {
  source?: number;
  sampler?: number;
};

type GltfSampler = {
  magFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
};

type GltfJson = {
  asset?: { copyright?: unknown };
  extensions?: Record<string, unknown>;
  scene?: number;
  scenes?: GltfScene[];
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  images?: GltfImage[];
  textures?: GltfTexture[];
  samplers?: GltfSampler[];
  materials?: GltfMaterial[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
};

const GLTF_MAG_FILTERS = new Set([9728, 9729]);
const GLTF_MIN_FILTERS = new Set([9728, 9729, 9984, 9985, 9986, 9987]);
const GLTF_WRAP_MODES = new Set([33071, 33648, 10497]);

const samplerValue = <T extends number>(
  candidate: number | undefined,
  fallback: T,
  allowed: ReadonlySet<number>,
  label: string,
): T => {
  const resolved = candidate ?? fallback;
  if (!allowed.has(resolved)) {
    throw new Error(`glTF sampler has an invalid ${label}: ${resolved}`);
  }
  return resolved as T;
};

type ParsedGltf = {
  json: GltfJson;
  buffers: GltfBuffer[];
};

type TextureResult = {
  texture: DecodedTexture;
  orientation: string;
  sourceColorSpace: "srgb" | "linear";
};

type PendingMeshPrimitive = {
  kind: "mesh";
  rtc: RtcPrimitiveResult;
  colors?: Float32Array;
  materialIndex?: number;
  features?: readonly GeometryFeatureIds[];
};

type PendingPrimitive =
  | PendingMeshPrimitive
  | DecodedGaussianPrimitive
  | DecodedPointPrimitive;

const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;
const COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};
const COMPONENT_BYTES: Readonly<Record<number, number>> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

const decodeSource = (request: DecodeTileRequest): string =>
  request.stageTilesetContent?.path ??
  (request.requestPolicy ? "tileset.content" : request.contentUrl);

const X_UP_TO_Z_UP: Mat4 = [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1];

const gltfUpAxisTransform = (request: DecodeTileRequest): readonly number[] => {
  switch (request.gltfUpAxis) {
    case "X":
      return X_UP_TO_Z_UP;
    case "Z":
      return IDENTITY;
    default:
      return Y_UP_TO_Z_UP;
  }
};

const gltfRtcCenter = (gltf: GltfJson, path: string): Vec3 | undefined => {
  const rtc = gltf.extensions?.CESIUM_RTC;
  if (rtc === undefined) return undefined;
  const center =
    rtc && typeof rtc === "object" && "center" in rtc ? rtc.center : undefined;
  if (
    !Array.isArray(center) ||
    center.length !== 3 ||
    center.some((value) => !Number.isFinite(value))
  )
    throw new TileDecodeError(
      path,
      "decode",
      "CESIUM_RTC.center requires three finite coordinates",
    );
  return [center[0], center[1], center[2]] as Vec3;
};

const fetchDependencyResponse = async (
  request: DecodeTileRequest,
  url: string,
  signal: AbortSignal,
): Promise<Response> => {
  const policy = request.requestPolicy;
  let response: Response;
  try {
    response = policy
      ? await fetchTilesetRequest(policy, url, undefined, signal)
      : await fetch(url, { signal });
  } catch (error) {
    if (error instanceof TilesetRequestError && error.kind === "network") {
      throw new TileTransportError("glTF dependency request failed");
    }
    throw error;
  }
  if (!response.ok) {
    if (policy?.provider === "google-maps")
      await checkGoogleTileSession(url, response, signal);
    void response.body?.cancel().catch(() => {});
    if (policy && (response.status === 401 || response.status === 403)) {
      throw new TileDependencyAuthorizationError(
        decodeSource(request),
        response.status,
      );
    }
    throw new TileResponseError(
      policy ? "glTF dependency" : url,
      response.status,
    );
  }
  return response;
};

const requireIndex = <T>(
  array: readonly T[] | undefined,
  index: number,
  label: string,
): T => {
  const value = array?.[index];
  if (!value) throw new Error(`${label} ${index} is missing`);
  return value;
};

const copyArrayBuffer = (data: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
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

const hasExtension = (json: GltfJson, extension: string): boolean =>
  [...(json.extensionsUsed ?? []), ...(json.extensionsRequired ?? [])].includes(
    extension,
  );

const validUrl = (value: string, label: string): string => {
  if (
    !value ||
    [...value].some((character) => character.charCodeAt(0) < 0x20)
  ) {
    throw new Error(`${label} must be a non-empty URL`);
  }
  try {
    return new URL(value).href;
  } catch {
    throw new Error(`${label} must be an absolute URL`);
  }
};

type DataUriDescriptor = {
  mediaType?: string;
  payload: string;
  base64: boolean;
};

const dataUriDescriptor = (value: string): DataUriDescriptor | null => {
  if (!/^data:/iu.test(value)) return null;
  if ([...value].some((character) => character.charCodeAt(0) < 0x20)) {
    throw new Error("embedded glTF data URI contains a control character");
  }
  const comma = value.indexOf(",");
  if (comma < 5) throw new Error("embedded glTF data URI has no payload");
  const metadata = value.slice(5, comma);
  const fields = metadata.split(";");
  const mediaType = fields[0] || undefined;
  if (
    mediaType !== undefined &&
    !/^[!#$&^_.+\-\w]+\/[!#$&^_.+\-\w]+$/u.test(mediaType)
  ) {
    throw new Error("embedded glTF data URI has an invalid media type");
  }
  const parameters = fields.slice(1);
  const base64 = parameters.at(-1)?.toLowerCase() === "base64";
  const regularParameters = base64 ? parameters.slice(0, -1) : parameters;
  if (
    regularParameters.some(
      (parameter) =>
        !/^[!#$&^_.+\-\w]+=[^;\s]*$/u.test(parameter) ||
        parameter.toLowerCase() === "base64",
    )
  ) {
    throw new Error("embedded glTF data URI has invalid parameters");
  }
  const payload = value.slice(comma + 1);
  if (base64) {
    if (
      payload.length % 4 !== 0 ||
      !/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/u.test(
        payload,
      )
    ) {
      throw new Error("embedded glTF data URI has invalid base64 data");
    }
  } else if (
    /%(?![\dA-Fa-f]{2})/u.test(payload) ||
    /[^\x20-\x7e]/u.test(payload) ||
    /[#?]/u.test(payload)
  ) {
    throw new Error("embedded glTF data URI has invalid percent-encoded data");
  }
  return {
    ...(mediaType ? { mediaType: mediaType.toLowerCase() } : {}),
    payload,
    base64,
  };
};

const decodeDataUri = (
  value: string,
): { bytes: Uint8Array; mediaType?: string } | null => {
  const descriptor = dataUriDescriptor(value);
  if (!descriptor) return null;
  let bytes: Uint8Array;
  if (descriptor.base64) {
    const decoded = atob(descriptor.payload);
    bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  } else {
    const output: number[] = [];
    for (let index = 0; index < descriptor.payload.length; index += 1) {
      const character = descriptor.payload[index]!;
      if (character === "%") {
        output.push(
          Number.parseInt(descriptor.payload.slice(index + 1, index + 3), 16),
        );
        index += 2;
      } else {
        output.push(character.charCodeAt(0));
      }
    }
    bytes = Uint8Array.from(output);
  }
  return {
    bytes,
    ...(descriptor.mediaType ? { mediaType: descriptor.mediaType } : {}),
  };
};

const wasmModules = (
  wasm: DecodeWasmUrls | undefined,
): Record<string, unknown> => {
  const modules: Record<string, unknown> = {};
  if (wasm?.draco) {
    modules["draco_wasm_wrapper.js"] = validUrl(
      wasm.draco.wrapperUrl,
      "Draco wrapper URL",
    );
    modules["draco_decoder.wasm"] = validUrl(
      wasm.draco.wasmUrl,
      "Draco WASM URL",
    );
  }
  if (wasm?.basis) {
    modules["basis_encoder.js"] = validUrl(
      wasm.basis.encoderUrl,
      "Basis encoder URL",
    );
    modules["basis_encoder.wasm"] = validUrl(
      wasm.basis.wasmUrl,
      "Basis encoder WASM URL",
    );
  }
  return modules;
};

export const dependencyUrl = (
  request: DecodeTileRequest,
  value: string,
): string => {
  if (request.requestPolicy) {
    return resolveTilesetRequestUrl(
      request.requestPolicy,
      value,
      request.contentUrl,
      decodeSource(request),
    );
  }
  if (!request.dependencyRootUrl || !value) {
    throw new Error(
      `external glTF dependency URI is not same-root relative: ${value}`,
    );
  }
  const forms = [value];
  for (;;) {
    const current = forms.at(-1)!;
    if (/%(?![\dA-Fa-f]{2})/u.test(current)) {
      throw new Error(
        `external glTF dependency URI contains a malformed percent escape: ${value}`,
      );
    }
    const decoded = decodeURIComponent(current);
    if (decoded.includes("\0")) {
      throw new Error(
        `external glTF dependency URI contains a NUL byte: ${value}`,
      );
    }
    if (decoded === current) break;
    forms.push(decoded);
  }
  for (const form of forms) {
    let parsed: URL;
    try {
      parsed = new URL(form, "https://relative.invalid/");
    } catch {
      throw new Error(
        `external glTF dependency URI is not same-root relative: ${value}`,
      );
    }
    if (
      /^[a-z][a-z\d+.-]*:/iu.test(form) ||
      form.startsWith("//") ||
      form.startsWith("/") ||
      form.includes("\\") ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        `external glTF dependency URI is not same-root relative: ${value}`,
      );
    }
  }
  if (forms.some((form) => /%(?:2f|5c)/iu.test(form))) {
    throw new Error(
      `external glTF dependency URI contains an encoded path separator: ${value}`,
    );
  }
  const canonical = forms.at(-1)!;
  const parts = canonical.split("/");
  if (parts.some((part) => part === "..")) {
    throw new Error(
      `external glTF dependency URI contains invalid path segments: ${value}`,
    );
  }
  const root = new URL(request.dependencyRootUrl);
  const base = new URL(request.contentUrl);
  const normalized = parts
    .filter((part) => part !== "" && part !== ".")
    .join("/");
  if (!normalized) {
    throw new Error(
      `external glTF dependency URI contains invalid path segments: ${value}`,
    );
  }
  const resolved = new URL(normalized, base);
  const rootPath = root.pathname.endsWith("/")
    ? root.pathname
    : `${root.pathname}/`;
  if (
    resolved.origin !== root.origin ||
    !resolved.pathname.startsWith(rootPath)
  ) {
    throw new Error(
      `external glTF dependency escapes its registered root: ${value}`,
    );
  }
  return resolved.href;
};

const dependencyRequestForms = (
  contentUrl: string,
  value: string,
): readonly string[] => {
  const urls: string[] = [];
  let current = value;
  for (;;) {
    urls.push(new URL(current, contentUrl).href);
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      // A prior decoding pass may produce a literal percent in a valid URI.
      return urls;
    }
    if (decoded === current) return urls;
    current = decoded;
  }
};

const dependencyAllowlist = (
  request: DecodeTileRequest,
  json: GltfJson,
): {
  external: ReadonlyMap<string, string>;
  embedded: ReadonlyMap<string, string>;
} => {
  const external = new Map<string, string>();
  const embedded = new Map<string, string>();
  const candidates: string[] = [];
  const buffers = (json as GltfJson & { buffers?: { uri?: string }[] }).buffers;
  for (const buffer of buffers ?? []) {
    if (buffer.uri) candidates.push(buffer.uri);
  }
  for (const image of json.images ?? []) {
    if (image.uri) candidates.push(image.uri);
  }
  for (const candidate of candidates) {
    if (dataUriDescriptor(candidate)) {
      embedded.set(candidate, candidate);
      embedded.set(new URL(candidate).href, candidate);
      // loaders.gl 4 recognizes only a lower-case `data:` prefix before its
      // URL resolver. URI schemes are case-insensitive, so retain the locally
      // authorized bytes when it resolves an upper-case spelling against the
      // content directory instead.
      embedded.set(
        `${new URL(".", request.contentUrl).href}${candidate}`,
        candidate,
      );
      continue;
    }
    const canonical = dependencyUrl(request, candidate);
    for (const requestUrl of dependencyRequestForms(
      request.contentUrl,
      candidate,
    )) {
      external.set(requestUrl, canonical);
    }
    external.set(canonical, canonical);
  }
  return { external, embedded };
};

const defaultRasterDecoder = async (
  data: Uint8Array,
  mimeType: string,
): Promise<{ rgba: Uint8Array; width: number; height: number }> => {
  if (
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas !== "function"
  ) {
    throw new Error(
      "raster decode requires createImageBitmap and OffscreenCanvas",
    );
  }
  const bitmap = await createImageBitmap(
    new Blob([copyArrayBuffer(data)], { type: mimeType }),
  );
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("2D OffscreenCanvas context is unavailable");
    context.drawImage(bitmap, 0, 0);
    const image = context.getImageData(0, 0, bitmap.width, bitmap.height);
    return {
      rgba: new Uint8Array(
        image.data.buffer,
        image.data.byteOffset,
        image.data.byteLength,
      ),
      width: bitmap.width,
      height: bitmap.height,
    };
  } finally {
    bitmap.close();
  }
};

const defaultBasisTranscoder = async (
  data: Uint8Array,
  loadersFormat: "astc-4x4" | "bc7-m5" | "etc2" | "bc3" | "rgba32",
  _metadata: BasisMetadata,
  modules: Record<string, unknown>,
): Promise<BasisLevel[]> => {
  const result = (await parse(copyArrayBuffer(data), BasisLoader, {
    core: {
      worker: false,
      CDN: null,
      useLocalLibraries: true,
      mimeType: "image/ktx2",
    },
    modules,
    basis: {
      format: loadersFormat,
      containerFormat: "auto",
      module: "encoder",
    },
  })) as unknown;
  if (!Array.isArray(result) || !Array.isArray(result[0])) {
    throw new Error("Basis loader returned an invalid mip hierarchy");
  }
  return result[0].map((value: unknown, level: number) => {
    if (!value || typeof value !== "object") {
      throw new Error(`Basis mip ${level} is invalid`);
    }
    const candidate = value as {
      width?: unknown;
      height?: unknown;
      data?: unknown;
      compressed?: unknown;
    };
    if (
      typeof candidate.width !== "number" ||
      typeof candidate.height !== "number" ||
      !(candidate.data instanceof Uint8Array) ||
      typeof candidate.compressed !== "boolean"
    ) {
      throw new Error(`Basis mip ${level} has an invalid shape`);
    }
    return {
      width: candidate.width,
      height: candidate.height,
      data: candidate.data.slice(),
      compressed: candidate.compressed,
    };
  });
};

let basisRuntimePromise: Promise<unknown> | null = null;

const initializeBasisRuntime = async (
  modules: Record<string, unknown>,
): Promise<unknown> => {
  if (modules.basisEncoder) return modules.basisEncoder;
  const wrapperUrl = modules["basis_encoder.js"];
  const wasmUrl = modules["basis_encoder.wasm"];
  if (typeof wrapperUrl !== "string" || typeof wasmUrl !== "string") {
    throw new Error("Basis runtime requires injected encoder and WASM URLs");
  }
  const loadOptions = {
    useLocalLibraries: false,
    CDN: null,
    modules,
  };
  const [loadedFactory, wasmBinary] = await Promise.all([
    loadLibrary(wrapperUrl, "textures", loadOptions),
    loadLibrary(wasmUrl, "textures", loadOptions),
  ]);
  const globalFactory = (globalThis as { BASIS?: unknown }).BASIS;
  const factory = loadedFactory ?? globalFactory;
  if (typeof factory !== "function") {
    throw new Error("Basis encoder wrapper did not install a module factory");
  }
  const runtime = (await factory({ wasmBinary })) as {
    BasisFile?: unknown;
    KTX2File?: unknown;
    BasisEncoder?: unknown;
    initializeBasis?: () => void;
  };
  if (!runtime || typeof runtime.KTX2File !== "function") {
    throw new Error("Basis encoder runtime is missing KTX2File");
  }
  runtime.initializeBasis?.();
  return {
    BasisFile: runtime.BasisFile,
    KTX2File: runtime.KTX2File,
    BasisEncoder: runtime.BasisEncoder,
  };
};

const defaultBasisRuntimeProvider = async (
  modules: Record<string, unknown>,
): Promise<BasisRuntimeProviderResult> => {
  if (modules.basisEncoder) {
    return { basisEncoder: modules.basisEncoder, initializedNow: false };
  }
  const initializedNow = basisRuntimePromise === null;
  if (initializedNow) basisRuntimePromise = initializeBasisRuntime(modules);
  try {
    return {
      basisEncoder: await basisRuntimePromise!,
      initializedNow,
    };
  } catch (error) {
    if (initializedNow) basisRuntimePromise = null;
    throw error;
  }
};

const componentValue = (
  data: DataView,
  offset: number,
  componentType: number,
): number => {
  switch (componentType) {
    case 5120:
      return data.getInt8(offset);
    case 5121:
      return data.getUint8(offset);
    case 5122:
      return data.getInt16(offset, true);
    case 5123:
      return data.getUint16(offset, true);
    case 5125:
      return data.getUint32(offset, true);
    case 5126:
      return data.getFloat32(offset, true);
    default:
      throw new Error(`glTF component type ${componentType} is unsupported`);
  }
};

const normalizedComponent = (value: number, componentType: number): number => {
  switch (componentType) {
    case 5120:
      return Math.max(value / 127, -1);
    case 5121:
      return value / 255;
    case 5122:
      return Math.max(value / 32_767, -1);
    case 5123:
      return value / 65_535;
    case 5125:
      return value / 4_294_967_295;
    default:
      return value;
  }
};

/** The glTF component type an integer typed array holds, if it is one. */
const integerComponentType = (value: ArrayBufferView): number | null =>
  value instanceof Int8Array
    ? 5120
    : value instanceof Uint8Array
      ? 5121
      : value instanceof Int16Array
        ? 5122
        : value instanceof Uint16Array
          ? 5123
          : value instanceof Uint32Array
            ? 5125
            : null;

/**
 * `normalized` is the flag the original accessor declared. An expanded
 * accessor cannot carry it: loaders.gl rebuilds decompressed Draco attributes
 * without it, so the caller reads it from the glTF as authored.
 */
const accessorFloats = (
  reference: number | ExpandedAccessor | undefined,
  expectedType: "SCALAR" | "VEC2" | "VEC3" | "VEC4",
  gltf: ParsedGltf,
  normalized = false,
): Float32Array | undefined => {
  if (reference === undefined) return undefined;
  if (typeof reference !== "number") {
    if (!ArrayBuffer.isView(reference.value)) {
      throw new Error("expanded glTF accessor has no typed value");
    }
    const values = reference.value as unknown as ArrayLike<number>;
    const componentType = integerComponentType(reference.value);
    return normalized && componentType !== null
      ? Float32Array.from(values, (value) =>
          normalizedComponent(value, componentType),
        )
      : Float32Array.from(values);
  }
  const accessor = requireIndex(gltf.json.accessors, reference, "accessor");
  if (accessor.type !== expectedType || accessor.sparse) {
    throw new Error(
      `glTF accessor ${reference} must be a non-sparse ${expectedType}`,
    );
  }
  const components = COMPONENTS[accessor.type];
  const componentBytes = COMPONENT_BYTES[accessor.componentType];
  if (!components || !componentBytes) {
    throw new Error(`glTF accessor ${reference} has an unsupported type`);
  }
  const bufferView = requireIndex(
    gltf.json.bufferViews,
    accessor.bufferView ?? -1,
    "bufferView",
  );
  const buffer = requireIndex(gltf.buffers, bufferView.buffer, "buffer");
  const stride = bufferView.byteStride ?? componentBytes * components;
  if (stride < componentBytes * components) {
    throw new Error(`glTF accessor ${reference} has an invalid byte stride`);
  }
  const start =
    buffer.byteOffset +
    (bufferView.byteOffset ?? 0) +
    (accessor.byteOffset ?? 0);
  const end =
    start +
    Math.max(0, accessor.count - 1) * stride +
    componentBytes * components;
  if (start < 0 || end > buffer.arrayBuffer.byteLength) {
    throw new Error(`glTF accessor ${reference} exceeds its buffer`);
  }
  const data = new DataView(buffer.arrayBuffer);
  const output = new Float32Array(accessor.count * components);
  for (let element = 0; element < accessor.count; element += 1) {
    for (let component = 0; component < components; component += 1) {
      const value = componentValue(
        data,
        start + element * stride + component * componentBytes,
        accessor.componentType,
      );
      output[element * components + component] = accessor.normalized
        ? normalizedComponent(value, accessor.componentType)
        : value;
    }
  }
  return output;
};

/**
 * Indices loaders.gl already expanded. A Uint32Array is copied at its own
 * width; every other accepted integer width is narrowed to Uint16Array when
 * its largest index fits and widened to Uint32Array when it does not.
 *
 * Exported so index-width selection can be tested at every accepted source
 * width; the decoder pins Draco to triangle-list output, which only ever
 * reaches this through the Uint32Array branch.
 */
export const expandedIndices = (
  source: ArrayBufferView,
): Uint16Array | Uint32Array => {
  if (source instanceof Uint32Array) return source.slice();
  if (
    !(
      source instanceof Uint16Array ||
      source instanceof Uint8Array ||
      source instanceof Int8Array ||
      source instanceof Int16Array ||
      source instanceof Int32Array
    )
  ) {
    throw new Error("expanded glTF indices have an invalid typed value");
  }
  // Scan for the width rather than spreading into Math.max: a spread this wide
  // overflows the call stack, and compressed primitives reach that size.
  let max = 0;
  for (let index = 0; index < source.length; index += 1) {
    const value = source[index]!;
    if (value < 0) throw new Error("glTF indices must be unsigned");
    if (value > max) max = value;
  }
  return max <= 65_535 ? new Uint16Array(source) : new Uint32Array(source);
};

const accessorIndices = (
  reference: number | ExpandedAccessor | undefined,
  gltf: ParsedGltf,
): Uint16Array | Uint32Array | undefined => {
  if (reference === undefined) return undefined;
  if (typeof reference !== "number") return expandedIndices(reference.value);
  const accessor = requireIndex(gltf.json.accessors, reference, "accessor");
  if (
    accessor.type !== "SCALAR" ||
    accessor.sparse ||
    ![5121, 5123, 5125].includes(accessor.componentType)
  ) {
    throw new Error(`glTF index accessor ${reference} is unsupported`);
  }
  const bufferView = requireIndex(
    gltf.json.bufferViews,
    accessor.bufferView ?? -1,
    "bufferView",
  );
  const buffer = requireIndex(gltf.buffers, bufferView.buffer, "buffer");
  const bytes = COMPONENT_BYTES[accessor.componentType]!;
  const stride = bufferView.byteStride ?? bytes;
  const start =
    buffer.byteOffset +
    (bufferView.byteOffset ?? 0) +
    (accessor.byteOffset ?? 0);
  const end = start + Math.max(0, accessor.count - 1) * stride + bytes;
  if (stride < bytes || start < 0 || end > buffer.arrayBuffer.byteLength) {
    throw new Error(`glTF index accessor ${reference} exceeds its buffer`);
  }
  const data = new DataView(buffer.arrayBuffer);
  const output =
    accessor.componentType === 5125
      ? new Uint32Array(accessor.count)
      : new Uint16Array(accessor.count);
  for (let index = 0; index < accessor.count; index += 1) {
    output[index] = componentValue(
      data,
      start + index * stride,
      accessor.componentType,
    );
  }
  return output;
};

/** Preserve strip winding; repeated indices join strips without drawing faces. */
const triangulateStrip = (
  indices: Uint16Array | Uint32Array | undefined,
  vertexCount: number,
): Uint16Array | Uint32Array => {
  const count = indices?.length ?? vertexCount;
  const at = (index: number): number => indices?.[index] ?? index;
  let triangles = 0;
  for (let i = 2; i < count; i += 1) {
    const a = at(i - 2),
      b = at(i - 1),
      c = at(i);
    if (a !== b && b !== c && a !== c) triangles += 1;
  }
  const result =
    vertexCount <= 65_536
      ? new Uint16Array(triangles * 3)
      : new Uint32Array(triangles * 3);
  let offset = 0;
  for (let i = 2; i < count; i += 1) {
    const a = at(i - 2),
      b = at(i - 1),
      c = at(i);
    if (a === b || b === c || a === c) continue;
    result[offset++] = i % 2 === 0 ? a : b;
    result[offset++] = i % 2 === 0 ? b : a;
    result[offset++] = c;
  }
  return result;
};

const nodeMatrix = (node: GltfNode): Mat4 => {
  if (node.matrix) {
    if (
      node.matrix.length !== 16 ||
      node.matrix.some((value) => !Number.isFinite(value))
    ) {
      throw new Error("glTF node matrix must contain 16 finite numbers");
    }
    return [...node.matrix] as Mat4;
  }
  const translation = node.translation ?? [0, 0, 0];
  const scale = node.scale ?? [1, 1, 1];
  const rotation = node.rotation ?? [0, 0, 0, 1];
  if (
    translation.length !== 3 ||
    scale.length !== 3 ||
    rotation.length !== 4 ||
    [...translation, ...scale, ...rotation].some(
      (value) => !Number.isFinite(value),
    )
  ) {
    throw new Error("glTF node TRS values must be finite and correctly sized");
  }
  const length = Math.hypot(...rotation);
  if (length <= 1e-12) throw new Error("glTF node quaternion is degenerate");
  const [x, y, z, w] = rotation.map((value) => value / length) as [
    number,
    number,
    number,
    number,
  ];
  const sx = scale[0]!;
  const sy = scale[1]!;
  const sz = scale[2]!;
  return [
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    translation[0]!,
    translation[1]!,
    translation[2]!,
    1,
  ];
};

const vertexColors = (
  reference: number | ExpandedAccessor | undefined,
  gltf: ParsedGltf,
  vertexCount: number,
): Float32Array | undefined => {
  if (reference === undefined) return undefined;
  const accessor =
    typeof reference === "number"
      ? requireIndex(gltf.json.accessors, reference, "color accessor")
      : reference;
  if (accessor.type !== "VEC3" && accessor.type !== "VEC4") {
    throw new Error("glTF COLOR_0 must be VEC3 or VEC4");
  }
  // glTF allows integer colors only as normalized values.
  const values = accessorFloats(reference, accessor.type, gltf, true)!;
  const components = accessor.type === "VEC3" ? 3 : 4;
  if (
    values.length !== vertexCount * components ||
    values.some((value) => !Number.isFinite(value) || value < 0 || value > 1)
  ) {
    throw new Error(
      "glTF COLOR_0 must match POSITION and contain normalized colors",
    );
  }
  const colors = new Float32Array(vertexCount * 4).fill(1);
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    colors.set(
      values.subarray(vertex * components, (vertex + 1) * components),
      vertex * 4,
    );
  }
  return colors;
};

const pointColorByte = (linear: number): number =>
  Math.round(
    255 *
      (linear <= 0.0031308
        ? linear * 12.92
        : 1.055 * linear ** (1 / 2.4) - 0.055),
  );

const pointPrimitive = (
  gltf: ParsedGltf,
  primitive: GltfPrimitive,
  positions: Float32Array,
  material: GltfMaterial | undefined,
  sceneTransform: Mat4,
  world: Mat4,
  path: string,
  features?: readonly GeometryFeatureIds[],
): DecodedPointPrimitive => {
  if (material?.pbrMetallicRoughness?.baseColorTexture) {
    throw new TilesetUnsupportedError("textured glTF POINTS", path);
  }
  const base = material?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1];
  if (
    base.length !== 4 ||
    base.some((value) => !Number.isFinite(value) || value < 0 || value > 1)
  ) {
    throw new TilesetValidationError(
      path,
      "glTF POINTS baseColorFactor must contain four values in [0,1]",
    );
  }
  const indices = accessorIndices(primitive.indices, gltf);
  const vertexCount = positions.length / 3;
  const pointCount = indices?.length ?? vertexCount;
  if (pointCount === 0 || pointCount * 15 > MAX_TILESET_CONTENT_BYTES) {
    throw new TilesetValidationError(
      path,
      "glTF POINTS count lies outside the tile byte limit",
    );
  }
  const colors = vertexColors(primitive.attributes.COLOR_0, gltf, vertexCount);
  const usesAlpha =
    material?.alphaMode === "MASK" || material?.alphaMode === "BLEND";
  if (
    usesAlpha &&
    material?.alphaMode === "MASK" &&
    (material.alphaCutoff ?? 0.5) > 1
  ) {
    throw new TilesetUnsupportedError("prepared point alpha", path);
  }
  const selected = indices ? new Float32Array(pointCount * 3) : positions;
  const rgb = new Uint8Array(pointCount * 3);
  for (let index = 0; index < pointCount; index += 1) {
    const vertex = indices?.[index] ?? index;
    if (!Number.isSafeInteger(vertex) || vertex >= vertexCount || vertex < 0) {
      throw new TilesetValidationError(
        path,
        "glTF POINTS index lies outside its POSITION accessor",
      );
    }
    if (usesAlpha && (colors?.[vertex * 4 + 3] ?? 1) * base[3]! !== 1) {
      throw new TilesetUnsupportedError("prepared point alpha", path);
    }
    for (let axis = 0; axis < 3; axis += 1) {
      if (indices) selected[index * 3 + axis] = positions[vertex * 3 + axis]!;
      rgb[index * 3 + axis] = pointColorByte(
        (colors?.[vertex * 4 + axis] ?? 1) * base[axis]!,
      );
    }
  }
  const rtc = flattenPointsToRtc(selected, sceneTransform, world);
  if (rtc.positions.some((value) => !Number.isFinite(value))) {
    throw new TilesetValidationError(
      path,
      "glTF POINTS range exceeds the renderer coordinate precision",
    );
  }
  return {
    kind: "points",
    ...orderTileForProgressiveDrawing(
      {
        ...rtc,
        pointCount,
        rgb,
        ...(features
          ? {
              sourcePointIndices: indices
                ? Uint32Array.from(indices)
                : Uint32Array.from({ length: pointCount }, (_, index) => index),
            }
          : {}),
      },
      path,
    ),
    ...(features ? { features } : {}),
  };
};

const readLegacyMeshFeature = (
  gltf: ParsedGltf,
  authored: GltfJson,
  primitive: GltfPrimitive,
  declaration: GltfPrimitive | undefined,
  vertices: number,
  table: FeatureTable,
  path: string,
): GeometryFeatureIds | undefined => {
  const draco = declaration?.extensions?.KHR_draco_mesh_compression as
    | { attributes?: Record<string, unknown> }
    | undefined;
  const dracoId = draco?.attributes?._BATCHID;
  const reference = primitive.attributes._BATCHID;
  if (dracoId === undefined) {
    if (reference === undefined) return undefined;
    return readLegacyFeatureIds(
      accessorFloats(reference, "SCALAR", gltf)!,
      vertices,
      table,
      path,
    );
  }
  if (
    typeof dracoId !== "number" ||
    !Number.isSafeInteger(dracoId) ||
    dracoId < 0 ||
    dracoId > 0xffff_ffff
  ) {
    throw new TilesetValidationError(path, "invalid Draco batch attribute id");
  }
  const authoredIndex = declaration?.attributes._BATCHID;
  const accessor =
    typeof authoredIndex === "number"
      ? authored.accessors?.[authoredIndex]
      : undefined;
  if (!accessor || accessor.type !== "SCALAR" || accessor.normalized) {
    throw new TilesetValidationError(
      path,
      "expected a non-normalized Draco SCALAR accessor",
    );
  }
  // loaders.gl names unnamed Draco attributes by unique id. The extension
  // maps that id to the glTF semantic independently for each primitive.
  const batchAttribute =
    primitive.attributes["CUSTOM_ATTRIBUTE_" + dracoId] ?? reference;
  if (batchAttribute === undefined) {
    throw new TilesetValidationError(path, "missing Draco batch attribute");
  }
  return readLegacyFeatureIds(
    accessorFloats(batchAttribute, "SCALAR", gltf)!,
    vertices,
    table,
    path,
    accessor.componentType === 5126,
  );
};

const applySceneRtc = async (
  gltf: ParsedGltf,
  authored: GltfJson,
  sceneTransform: Mat4,
  tileUri: string,
  tilePath: string,
  metadataTables?: readonly FeatureTable[],
  legacyBatch?: FeatureTable,
): Promise<PendingPrimitive[]> => {
  const scene = requireIndex(
    gltf.json.scenes,
    gltf.json.scene ?? 0,
    "active scene",
  );
  const pending: PendingPrimitive[] = [];
  const visiting = new Set<number>();
  const visit = async (
    nodeIndex: number,
    parent: readonly number[],
  ): Promise<void> => {
    if (visiting.has(nodeIndex))
      throw new Error("glTF node graph contains a cycle");
    const node = requireIndex(gltf.json.nodes, nodeIndex, "node");
    visiting.add(nodeIndex);
    const world = multiplyMat4(parent, nodeMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = requireIndex(gltf.json.meshes, node.mesh, "mesh");
      for (const [primitiveIndex, primitive] of mesh.primitives.entries()) {
        const authoredPrimitive =
          authored.meshes?.[node.mesh]?.primitives[primitiveIndex];
        const gaussianExtension =
          authoredPrimitive?.extensions?.[GAUSSIAN_EXTENSION];
        if (gaussianExtension !== undefined) {
          if (
            node.skin !== undefined ||
            authoredPrimitive?.targets !== undefined
          ) {
            throw new TileDecodeError(
              tileUri,
              "profile",
              `${GAUSSIAN_EXTENSION}: skinning and morph targets are not supported`,
            );
          }
          const extension = gaussianExtension as Record<string, unknown>;
          const nested = extension?.extensions as
            | Record<string, unknown>
            | undefined;
          if (nested?.[SPZ_EXTENSION] !== undefined) {
            if (primitive.mode !== 0 || primitive.indices !== undefined) {
              throw new TileDecodeError(
                tileUri,
                "profile",
                `${SPZ_EXTENSION} requires non-indexed POINTS`,
              );
            }
            const compressed = nested[SPZ_EXTENSION] as {
              bufferView?: unknown;
            };
            if (
              !compressed ||
              !Number.isSafeInteger(compressed.bufferView) ||
              (compressed.bufferView as number) < 0
            ) {
              throw new TileDecodeError(
                tileUri,
                "decode",
                `${SPZ_EXTENSION} requires a valid bufferView`,
              );
            }
            const view = requireIndex(
              gltf.json.bufferViews,
              compressed.bufferView as number,
              "SPZ bufferView",
            );
            const buffer = requireIndex(
              gltf.buffers,
              view.buffer,
              "SPZ buffer",
            );
            const offset = buffer.byteOffset + (view.byteOffset ?? 0);
            if (
              !Number.isSafeInteger(offset) ||
              !Number.isSafeInteger(view.byteLength) ||
              offset < buffer.byteOffset ||
              view.byteLength <= 0 ||
              offset + view.byteLength >
                buffer.byteOffset + buffer.byteLength ||
              offset + view.byteLength > buffer.arrayBuffer.byteLength
            ) {
              throw new TileDecodeError(
                tileUri,
                "decode",
                `${SPZ_EXTENSION} bufferView exceeds its buffer`,
              );
            }
            const positionIndex = authoredPrimitive?.attributes.POSITION;
            if (typeof positionIndex !== "number")
              throw new Error(`${SPZ_EXTENSION}: missing POSITION accessor`);
            const position = requireIndex(
              authored.accessors,
              positionIndex,
              "SPZ POSITION",
            );
            for (const reference of Object.values(
              authoredPrimitive!.attributes,
            )) {
              if (
                typeof reference !== "number" ||
                requireIndex(authored.accessors, reference, "SPZ attribute")
                  .count !== position.count
              ) {
                throw new Error(
                  `${SPZ_EXTENSION}: inconsistent attribute counts`,
                );
              }
            }
            const opacity = nested[SPLAT_OPACITY_EXTENSION];
            pending.push(
              await decodeSpzGaussian({
                bytes: new Uint8Array(
                  buffer.arrayBuffer,
                  offset,
                  view.byteLength,
                ),
                extension,
                count: position.count,
                modelToScene: multiplyMat4(sceneTransform, world),
                tileUri,
                ...(opacity && typeof opacity === "object"
                  ? {
                      opacity: {
                        extension: opacity as Record<string, unknown>,
                        readAccessor(index, encoding) {
                          const descriptor = requireIndex(
                            authored.accessors,
                            index,
                            "splat opacity accessor",
                          );
                          const normalized = encoding === "unorm16";
                          if (
                            descriptor.type !== "SCALAR" ||
                            descriptor.sparse ||
                            descriptor.componentType !==
                              (encoding === "float32" ? 5126 : 5123) ||
                            (descriptor.normalized === true) !== normalized ||
                            descriptor.count !== position.count
                          ) {
                            throw new Error(
                              "invalid EXT_splat_opacity accessor",
                            );
                          }
                          const values = accessorFloats(
                            index,
                            "SCALAR",
                            gltf,
                            normalized,
                          );
                          if (!values)
                            throw new Error(
                              "missing EXT_splat_opacity accessor",
                            );
                          if (encoding !== "float16") return values;
                          return Float32Array.from(values, (bits) => {
                            const sign = bits & 0x8000 ? -1 : 1;
                            const exponent = (bits >> 10) & 31;
                            const fraction = bits & 1023;
                            return exponent === 31
                              ? fraction
                                ? NaN
                                : sign * Infinity
                              : sign *
                                  (exponent === 0
                                    ? fraction * 2 ** -24
                                    : (1 + fraction / 1024) *
                                      2 ** (exponent - 15));
                          });
                        },
                      },
                    }
                  : {}),
              }),
            );
            continue;
          }
          pending.push(
            decodeGaussian({
              extension: gaussianExtension,
              mode: primitive.mode,
              indexed: primitive.indices !== undefined,
              attributeNames: Object.keys(primitive.attributes),
              modelToScene: multiplyMat4(sceneTransform, world),
              tileUri,
              readAttribute: (semantic, expectedType, encodings) => {
                const reference = authoredPrimitive?.attributes[semantic];
                if (typeof reference !== "number") {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: missing ${semantic} accessor`,
                  );
                }
                const descriptor = requireIndex(
                  authored.accessors,
                  reference,
                  semantic,
                );
                if (
                  !Number.isSafeInteger(descriptor.count) ||
                  descriptor.count <= 0 ||
                  descriptor.sparse !== undefined
                ) {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: ${semantic} must be a non-sparse accessor with a positive count`,
                  );
                }
                if (
                  descriptor.type !== expectedType ||
                  !encodings.some(
                    (encoding) =>
                      descriptor.componentType === encoding.componentType &&
                      (descriptor.normalized === true) === encoding.normalized,
                  )
                ) {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: unsupported ${semantic} accessor encoding`,
                  );
                }
                if (
                  semantic === "POSITION" &&
                  descriptor.componentType !== 5126 &&
                  !hasExtension(authored, "KHR_mesh_quantization")
                ) {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: integer POSITION requires KHR_mesh_quantization`,
                  );
                }
                const values = accessorFloats(
                  primitive.attributes[semantic],
                  expectedType,
                  gltf,
                  descriptor.normalized,
                );
                if (!values)
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: missing ${semantic} attribute`,
                  );
                return values;
              },
            }),
          );
          continue;
        }
        const mode = primitive.mode ?? 4;
        if (![0, 4, 5].includes(mode)) {
          throw new Error(
            "only glTF POINTS, TRIANGLES and TRIANGLE_STRIP primitives are supported",
          );
        }
        const authoredAttributes =
          authored.meshes?.[node.mesh]?.primitives[primitiveIndex]?.attributes;
        const normalized = (attribute: string): boolean => {
          const index = authoredAttributes?.[attribute];
          return (
            typeof index === "number" &&
            authored.accessors?.[index]?.normalized === true
          );
        };
        const positions = accessorFloats(
          primitive.attributes.POSITION,
          "VEC3",
          gltf,
          normalized("POSITION"),
        );
        if (!positions)
          throw new Error("glTF primitive has no POSITION attribute");
        const normals = accessorFloats(
          primitive.attributes.NORMAL,
          "VEC3",
          gltf,
          normalized("NORMAL"),
        );
        const material =
          primitive.material === undefined
            ? undefined
            : requireIndex(gltf.json.materials, primitive.material, "material");
        const vertexCount = positions.length / 3;
        const featureDeclaration =
          authoredPrimitive?.extensions?.EXT_mesh_features;
        const gltfFeatures =
          metadataTables && featureDeclaration !== undefined
            ? readMeshFeatures(
                featureDeclaration,
                vertexCount,
                metadataTables,
                (semantic) => {
                  const reference = primitive.attributes[semantic];
                  const path = "extensions.EXT_mesh_features." + semantic;
                  if (reference === undefined)
                    throw new TilesetValidationError(
                      path,
                      "missing feature id accessor",
                    );
                  const authoredIndex = authoredAttributes?.[semantic];
                  const accessor =
                    typeof authoredIndex === "number"
                      ? authored.accessors?.[authoredIndex]
                      : undefined;
                  if (accessor?.normalized || accessor?.type !== "SCALAR")
                    throw new TilesetValidationError(
                      path,
                      "expected a non-normalized SCALAR accessor",
                    );
                  if (accessor.componentType === 5126)
                    return accessorFloats(reference, "SCALAR", gltf)!;
                  return accessorIndices(reference, gltf)!;
                },
              )
            : undefined;
        const legacyIds = legacyBatch
          ? readLegacyMeshFeature(
              gltf,
              authored,
              primitive,
              authoredPrimitive,
              vertexCount,
              legacyBatch,
              tilePath + ".gltf._BATCHID",
            )
          : undefined;
        const features = gltfFeatures ?? (legacyIds ? [legacyIds] : undefined);
        if (mode === 0) {
          const path =
            tilePath +
            ".gltf.meshes[" +
            node.mesh +
            "].primitives[" +
            primitiveIndex +
            "]";
          if (
            node.skin !== undefined ||
            authoredPrimitive?.targets !== undefined
          ) {
            throw new TilesetUnsupportedError(
              "skinned or morphed glTF POINTS",
              path,
            );
          }
          pending.push(
            pointPrimitive(
              gltf,
              primitive,
              positions,
              material,
              sceneTransform,
              world,
              path,
              features,
            ),
          );
          continue;
        }
        const textureInfo = material?.pbrMetallicRoughness?.baseColorTexture;
        const texCoord = textureInfo?.texCoord ?? 0;
        if (!Number.isInteger(texCoord) || texCoord < 0) {
          throw new Error(
            "glTF baseColorTexture texCoord must be a non-negative integer",
          );
        }
        const uvs = accessorFloats(
          primitive.attributes[`TEXCOORD_${texCoord}`],
          "VEC2",
          gltf,
          normalized(`TEXCOORD_${texCoord}`),
        );
        if (textureInfo && !uvs) {
          throw new Error(
            `glTF primitive has no TEXCOORD_${texCoord} attribute`,
          );
        }
        let indices = accessorIndices(primitive.indices, gltf);
        if (
          indices?.some(
            (index) => !Number.isSafeInteger(index) || index >= vertexCount,
          )
        ) {
          throw new Error(
            `glTF primitive index exceeds its ${vertexCount}-vertex POSITION accessor`,
          );
        }
        if (primitive.mode === 5)
          indices = triangulateStrip(indices, vertexCount);
        const colors = vertexColors(
          primitive.attributes.COLOR_0,
          gltf,
          vertexCount,
        );
        pending.push({
          kind: "mesh",
          ...(colors ? { colors } : {}),
          ...(features ? { features } : {}),
          rtc: flattenPrimitiveToRtc(
            {
              positions,
              ...(normals ? { normals } : {}),
              ...(uvs ? { uvs } : {}),
              ...(indices ? { indices } : {}),
            },
            sceneTransform,
            world,
          ),
          ...(primitive.material !== undefined
            ? { materialIndex: primitive.material }
            : {}),
        });
      }
    }
    for (const child of node.children ?? []) await visit(child, world);
    visiting.delete(nodeIndex);
  };
  for (const root of scene.nodes ?? []) await visit(root, IDENTITY);
  if (pending.length === 0)
    throw new Error("active glTF scene has no primitives");
  return pending;
};

const commonOrigin = (
  primitives: readonly PendingPrimitive[],
): [number, number, number] => {
  const minimum: [number, number, number] = [Infinity, Infinity, Infinity];
  const maximum: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const primitive of primitives) {
    if (primitive.kind === "points") continue;
    const rtc = primitive.kind === "mesh" ? primitive.rtc : undefined;
    const transform =
      primitive.kind === "gaussian" ? primitive.modelToScene : undefined;
    const positions =
      primitive.kind === "mesh" ? primitive.rtc.positions : primitive.positions;
    for (let offset = 0; offset < positions.length; offset += 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const absolute = rtc
          ? rtc.origin[axis]! + positions[offset + axis]!
          : transform![axis]! * positions[offset]! +
            transform![axis + 4]! * positions[offset + 1]! +
            transform![axis + 8]! * positions[offset + 2]! +
            transform![axis + 12]!;
        minimum[axis] = Math.min(minimum[axis]!, absolute);
        maximum[axis] = Math.max(maximum[axis]!, absolute);
      }
    }
  }
  if (minimum[0] === Infinity) return [0, 0, 0];
  return [
    minimum[0] + (maximum[0] - minimum[0]) / 2,
    minimum[1] + (maximum[1] - minimum[1]) / 2,
    minimum[2] + (maximum[2] - minimum[2]) / 2,
  ];
};

const rebasePositions = (
  rtc: RtcPrimitiveResult,
  origin: readonly [number, number, number],
): Float32Array => {
  const result = new Float32Array(rtc.positions.length);
  for (let offset = 0; offset < result.length; offset += 3) {
    result[offset] = rtc.origin[0] + rtc.positions[offset]! - origin[0];
    result[offset + 1] = rtc.origin[1] + rtc.positions[offset + 1]! - origin[1];
    result[offset + 2] = rtc.origin[2] + rtc.positions[offset + 2]! - origin[2];
  }
  return result;
};

const imageBytes = async (
  gltf: ParsedGltf,
  image: GltfImage,
  request: DecodeTileRequest,
  fetchDependency: (url: string) => Promise<ArrayBuffer>,
): Promise<{ bytes: Uint8Array; mediaType?: string }> => {
  if (image.bufferView !== undefined) {
    const view = requireIndex(
      gltf.json.bufferViews,
      image.bufferView,
      "image bufferView",
    );
    const buffer = requireIndex(gltf.buffers, view.buffer, "image buffer");
    const start = buffer.byteOffset + (view.byteOffset ?? 0);
    if (start < 0 || start + view.byteLength > buffer.arrayBuffer.byteLength) {
      throw new Error("glTF image exceeds its buffer");
    }
    return {
      bytes: new Uint8Array(buffer.arrayBuffer, start, view.byteLength).slice(),
      ...(image.mimeType ? { mediaType: image.mimeType } : {}),
    };
  }
  if (image.uri) {
    const embedded = decodeDataUri(image.uri);
    if (embedded) return embedded;
    const url = dependencyUrl(request, image.uri);
    return {
      bytes: new Uint8Array(await fetchDependency(url)),
      ...(image.mimeType ? { mediaType: image.mimeType } : {}),
    };
  }
  throw new Error("glTF image has neither a bufferView nor a URI");
};

const samplerFor = (
  json: GltfJson,
  samplerIndex: number | undefined,
): SerializableSampler => {
  const sampler =
    samplerIndex === undefined
      ? undefined
      : requireIndex(json.samplers, samplerIndex, "sampler");
  return {
    magFilter: samplerValue(
      sampler?.magFilter,
      9729,
      GLTF_MAG_FILTERS,
      "magFilter",
    ),
    minFilter: samplerValue(
      sampler?.minFilter,
      9987,
      GLTF_MIN_FILTERS,
      "minFilter",
    ),
    wrapS: samplerValue(sampler?.wrapS, 10497, GLTF_WRAP_MODES, "wrapS"),
    wrapT: samplerValue(sampler?.wrapT, 10497, GLTF_WRAP_MODES, "wrapT"),
  };
};

const orientationValue = (value: string | Uint8Array | undefined): string => {
  let orientation =
    value instanceof Uint8Array
      ? new TextDecoder().decode(value)
      : (value ?? "rd");
  while (orientation.endsWith("\0")) orientation = orientation.slice(0, -1);
  if (!/^[rl][du]$/u.test(orientation)) {
    throw new Error(`KTXorientation ${orientation} is unsupported`);
  }
  return orientation;
};

/** What every step of one tile's texture and material decode shares. */
type DecodeContext = {
  readonly gltf: ParsedGltf;
  readonly request: DecodeTileRequest;
  readonly options: DecodeTileOptions;
  readonly modules: Record<string, unknown>;
  readonly diagnostics: DecodeDiagnosticsAccumulator;
  /** One decode per image+sampler pair, shared by every material using it. */
  readonly textureCache: Map<string, Promise<TextureResult>>;
};

const basisMetadata = (bytes: Uint8Array): BasisMetadata => {
  const ktx = readKtx2(bytes);
  const descriptor = ktx.dataFormatDescriptor[0];
  if (!descriptor) throw new Error("KTX2 has no data format descriptor");
  const metadata: BasisMetadata = {
    width: ktx.pixelWidth,
    height: ktx.pixelHeight,
    levels: ktx.levels.map((level) => ({
      byteLength: level.levelData.byteLength,
    })),
    orientation: orientationValue(ktx.keyValue.KTXorientation),
    srgb: descriptor.transferFunction === 2,
  };
  if (
    !Number.isInteger(metadata.width) ||
    !Number.isInteger(metadata.height) ||
    metadata.width <= 0 ||
    metadata.height <= 0 ||
    metadata.levels.length === 0
  ) {
    throw new Error("KTX2 dimensions or mip chain are invalid");
  }
  return metadata;
};

const transcodeBasisLevels = async (
  bytes: Uint8Array,
  metadata: BasisMetadata,
  target: DecodeTextureTarget,
  { options, modules, diagnostics }: DecodeContext,
): Promise<BasisLevel[]> => {
  const transcode = options.transcodeBasis ?? defaultBasisTranscoder;
  const now = options.now ?? monotonicNow;
  const runtimeProvider =
    options.basisRuntimeProvider ??
    (options.transcodeBasis ? null : defaultBasisRuntimeProvider);
  let transcodeModules = modules;
  if (runtimeProvider) {
    const runtimeStarted = now();
    const runtime = await runtimeProvider(modules);
    const runtimeElapsed = Math.max(0, now() - runtimeStarted);
    if (runtime.initializedNow) {
      diagnostics.basisRuntimeInitializationMs += runtimeElapsed;
    }
    transcodeModules = {
      ...modules,
      basisEncoder: runtime.basisEncoder,
    };
  }
  const started = now();
  const levels = await transcode(
    bytes,
    loadersBasisFormat(target),
    metadata,
    transcodeModules,
  );
  const elapsed = Math.max(0, now() - started);
  diagnostics.basisTranscodeMs += elapsed;
  diagnostics.basisTranscodeSamplesMs.push(elapsed);
  diagnostics.basisTextures += 1;
  diagnostics.basisTarget = target;
  if (levels.length !== metadata.levels.length) {
    throw new Error(
      "Basis transcode did not retain the complete source mip chain",
    );
  }
  return levels;
};

const decodeKtx2Texture = async (
  bytes: Uint8Array,
  sampler: SerializableSampler,
  context: DecodeContext,
): Promise<TextureResult> => {
  const metadata = basisMetadata(bytes);
  await context.options.reserveMemory?.(
    metadata.width * metadata.height * 4 * 2,
  );
  const target =
    context.request.prepareMeshPages &&
    (metadata.width % 4 || metadata.height % 4)
      ? "rgba"
      : capabilityTarget(context.request.textureCapabilities);
  const levels = await transcodeBasisLevels(bytes, metadata, target, context);
  const sourceColorSpace = metadata.srgb ? "srgb" : "linear";
  if (target === "rgba") {
    const base = levels[0]!;
    if (
      base.compressed ||
      base.data.byteLength !== metadata.width * metadata.height * 4
    ) {
      throw new Error("Basis RGBA fallback did not return full RGBA32 pixels");
    }
    return {
      texture: {
        kind: "rgba",
        rgba: base.data.slice(),
        width: metadata.width,
        height: metadata.height,
        colorSpace: "srgb",
        sampler,
      },
      orientation: metadata.orientation,
      sourceColorSpace,
    };
  }
  if (levels.some((level) => !level.compressed)) {
    throw new Error("native Basis target returned an uncompressed mip");
  }
  return {
    texture: {
      kind: "compressed",
      format: target as CompressedTextureFormat,
      width: metadata.width,
      height: metadata.height,
      colorSpace: "srgb",
      levels: levels.map((level, index) => ({
        // loaders.gl clamps dimensions to the compressed block. Preserve
        // the logical KTX dimensions used by texture upload and sampling.
        width: Math.max(1, metadata.width >> index),
        height: Math.max(1, metadata.height >> index),
        data: level.data.slice(),
      })),
      sampler,
      capabilityKey: context.request.textureCapabilities.capabilityKey,
    },
    orientation: metadata.orientation,
    sourceColorSpace,
  };
};

const rasterDimensions = (
  bytes: Uint8Array,
): readonly [number, number] | null => {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.length >= 24 &&
    data.getUint32(0) === 0x89504e47 &&
    data.getUint32(4) === 0x0d0a1a0a
  ) {
    return [data.getUint32(16), data.getUint32(20)];
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = data.getUint16(offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    if (
      [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
        0xcf,
      ].includes(marker) &&
      length >= 7
    ) {
      return [data.getUint16(offset + 7), data.getUint16(offset + 5)];
    }
    offset += length + 2;
  }
  return null;
};

const fetchManagedDependency = async (
  request: DecodeTileRequest,
  url: string,
  options: DecodeTileOptions,
): Promise<ArrayBuffer> => {
  let reserved = 0;
  const reserve = async (bytes: number) => {
    if (bytes <= reserved) return;
    await options.reserveMemory?.(bytes - reserved);
    reserved = bytes;
  };
  return retryTileRequest(
    request.requestPolicy ? "glTF dependency" : url,
    async (signal) => {
      if (options.fetchDependency) {
        const bytes = await options.fetchDependency(url);
        await reserve(bytes.byteLength * 2);
        return bytes;
      }
      const response = await fetchDependencyResponse(request, url, signal);
      if (!options.reserveMemory) return response.arrayBuffer();
      const stated = Number(response.headers.get("content-length"));
      try {
        if (Number.isFinite(stated) && stated > 0) await reserve(stated * 2);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
      }
      if (!response.body) {
        const bytes = await response.arrayBuffer();
        await reserve(bytes.byteLength * 2);
        return bytes;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          length += next.value.byteLength;
          await reserve(length * 2);
          chunks.push(next.value);
        }
        const output = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          output.set(chunk, offset);
          offset += chunk.length;
        }
        return output.buffer;
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    },
  );
};

const decodeRasterTexture = async (
  bytes: Uint8Array,
  mimeType: string | undefined,
  sampler: SerializableSampler,
  options: DecodeTileOptions,
): Promise<TextureResult> => {
  const size = rasterDimensions(bytes);
  if (size) await options.reserveMemory?.(size[0] * size[1] * 4 * 3);
  const decoded = await (options.decodeRasterImage ?? defaultRasterDecoder)(
    bytes,
    mimeType ?? "application/octet-stream",
  );
  if (
    !Number.isInteger(decoded.width) ||
    !Number.isInteger(decoded.height) ||
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.rgba.byteLength !== decoded.width * decoded.height * 4
  ) {
    throw new Error("raster decoder returned an invalid RGBA image");
  }
  if (!size) await options.reserveMemory?.(decoded.rgba.byteLength * 3);
  return {
    texture: {
      kind: "rgba",
      rgba: decoded.rgba,
      width: decoded.width,
      height: decoded.height,
      colorSpace: "srgb",
      sampler,
    },
    orientation: "rd",
    sourceColorSpace: "srgb",
  };
};

const decodeTexture = async (
  textureIndex: number,
  context: DecodeContext,
): Promise<TextureResult> => {
  const { gltf, request, options } = context;
  const texture = requireIndex(gltf.json.textures, textureIndex, "texture");
  const image = requireIndex(gltf.json.images, texture.source ?? -1, "image");
  const { bytes, mediaType } = await imageBytes(gltf, image, request, (url) =>
    fetchManagedDependency(request, url, options),
  );
  const sampler = samplerFor(gltf.json, texture.sampler);
  const mimeType = image.mimeType ?? mediaType;
  return mimeType === "image/ktx2"
    ? decodeKtx2Texture(bytes, sampler, context)
    : decodeRasterTexture(bytes, mimeType, sampler, options);
};

export const normalizeTextureCoordinates = (
  uvs: Float32Array | undefined,
  orientation: string,
): void => {
  if (!/^[rl][du]$/u.test(orientation)) {
    throw new Error(`texture orientation ${orientation} is unsupported`);
  }
  if (!uvs || orientation === "rd") return;
  for (let offset = 0; offset < uvs.length; offset += 2) {
    if (orientation[0] === "l") uvs[offset] = 1 - uvs[offset]!;
    if (orientation[1] === "u") uvs[offset + 1] = 1 - uvs[offset + 1]!;
  }
};

const serializableMaterial = (
  material: GltfMaterial | undefined,
): SerializableMaterial => {
  const pbr = material?.pbrMetallicRoughness;
  return {
    version: 1,
    kind: "gltf-material",
    ...(material?.name ? { name: material.name } : {}),
    alphaMode:
      material?.alphaMode === "MASK" || material?.alphaMode === "BLEND"
        ? material.alphaMode
        : "OPAQUE",
    alphaCutoff: material?.alphaCutoff ?? 0.5,
    doubleSided: material?.doubleSided ?? false,
    unlit: material?.extensions?.KHR_materials_unlit !== undefined,
    metallicFactor: pbr?.metallicFactor ?? 1,
    roughnessFactor: pbr?.roughnessFactor ?? 1,
    emissiveFactor: [
      material?.emissiveFactor?.[0] ?? 0,
      material?.emissiveFactor?.[1] ?? 0,
      material?.emissiveFactor?.[2] ?? 0,
    ],
  };
};

const cachedTexture = (
  textureIndex: number,
  context: DecodeContext,
): Promise<TextureResult> => {
  const gltfTexture = requireIndex(
    context.gltf.json.textures,
    textureIndex,
    "texture",
  );
  const key = `${gltfTexture.source ?? -1}:${gltfTexture.sampler ?? -1}`;
  const cached = context.textureCache.get(key);
  if (cached) return cached;
  const decoding = decodeTexture(textureIndex, context);
  context.textureCache.set(key, decoding);
  return decoding;
};

const materialFor = async (
  materialIndex: number | undefined,
  primitive: RtcPrimitiveResult,
  context: DecodeContext,
): Promise<DecodedMaterial> => {
  const material =
    materialIndex === undefined
      ? undefined
      : requireIndex(context.gltf.json.materials, materialIndex, "material");
  const factor = material?.pbrMetallicRoughness?.baseColorFactor ?? [
    1, 1, 1, 1,
  ];
  if (factor.length !== 4 || factor.some((value) => !Number.isFinite(value))) {
    throw new Error("glTF baseColorFactor must contain four finite numbers");
  }
  const baseColorFactor = [...factor] as [number, number, number, number];
  const raw = serializableMaterial(material);
  const textureInfo = material?.pbrMetallicRoughness?.baseColorTexture;
  if (!textureInfo) return { baseColorFactor, raw };
  const decoded = await cachedTexture(textureInfo.index, context);
  raw.baseColorTexture = {
    texture: textureInfo.index,
    texCoord: textureInfo.texCoord ?? 0,
    orientation: decoded.orientation,
    sourceColorSpace: decoded.sourceColorSpace,
  };
  normalizeTextureCoordinates(primitive.uvs, decoded.orientation);
  return { baseColorFactor, baseColorTexture: decoded.texture, raw };
};

const totalByteLength = (buffers: ReadonlySet<ArrayBuffer>): number => {
  let total = 0;
  for (const buffer of buffers) total += buffer.byteLength;
  return total;
};

const actualBytes = (
  primitives: readonly DecodedPrimitive[],
): DecodedTileContent["byteEstimate"] => {
  const { geometry, textures } = collectContentBuffers(primitives);
  return {
    geometry: totalByteLength(geometry),
    textures: totalByteLength(textures),
  };
};

const checkedGeometryBytes = (bytes: number): number => {
  if (!Number.isSafeInteger(bytes))
    throw new Error("decoded geometry estimate exceeds the safe integer range");
  return bytes;
};

const estimatePrimitiveMemory = (
  primitive: GltfPrimitive,
  json: GltfJson,
): { retainedBytes: number; scratchBytes: number } => {
  if (
    primitive.extensions?.[GAUSSIAN_EXTENSION] !== undefined &&
    typeof primitive.attributes.POSITION === "number"
  ) {
    const position = requireIndex(
      json.accessors,
      primitive.attributes.POSITION,
      "Gaussian POSITION",
    );
    const profile = primitive.extensions[GAUSSIAN_EXTENSION] as {
      extensions?: Record<string, { bufferView?: number }>;
    };
    const compressed = profile.extensions?.[SPZ_EXTENSION];
    if (compressed && typeof compressed.bufferView === "number") {
      const view = requireIndex(
        json.bufferViews,
        compressed.bufferView,
        "SPZ bufferView",
      );
      return estimateSpzMemory(position.count, view.byteLength);
    }
    return {
      retainedBytes: position.count * (44 + 16 * 12) * 3 + 128,
      scratchBytes: 0,
    };
  }
  if (primitive.mode === 0) {
    const position = primitive.attributes.POSITION;
    const pointCount =
      typeof position === "number"
        ? requireIndex(json.accessors, position, "POINTS POSITION").count
        : 0;
    const submittedCount =
      typeof primitive.indices === "number"
        ? requireIndex(json.accessors, primitive.indices, "POINTS index").count
        : pointCount;
    if (
      submittedCount * 15 > MAX_TILESET_CONTENT_BYTES ||
      pointCount * 15 > MAX_TILESET_CONTENT_BYTES
    ) {
      throw new Error("glTF POINTS count exceeds the tile byte limit");
    }
    return {
      retainedBytes: 128 + pointCount * 56 + submittedCount * 52,
      scratchBytes: 0,
    };
  }
  // Accessor expansion, transformed Float64 positions, RTC rebasing, colors and
  // strip triangulation allocate independently for every node using a mesh.
  let bytes = 128;
  for (const reference of Object.values(primitive.attributes)) {
    if (typeof reference !== "number") continue;
    const accessor = requireIndex(json.accessors, reference, "accessor");
    bytes += accessor.count * (COMPONENTS[accessor.type] ?? 0) * 4 * 4;
  }
  if (typeof primitive.indices === "number") {
    const accessor = requireIndex(
      json.accessors,
      primitive.indices,
      "accessor",
    );
    bytes += accessor.count * 4 * 4;
  } else if (
    primitive.mode === 5 &&
    typeof primitive.attributes.POSITION === "number"
  ) {
    const accessor = requireIndex(
      json.accessors,
      primitive.attributes.POSITION,
      "POSITION",
    );
    bytes += accessor.count * 3 * 4;
  }
  return { retainedBytes: bytes, scratchBytes: 0 };
};

/** Visit meshes and estimate the active scene without expanding repeated node subtrees. */
const sceneInstanceBytes = (
  json: GltfJson,
  primitiveBytes: (primitive: GltfPrimitive) => number,
): number => {
  const scene = requireIndex(json.scenes, json.scene ?? 0, "active scene");
  const estimates = new Map<number, number>();
  const meshEstimates = new Map<number, number>();
  const visiting = new Set<number>();
  let total = 0;
  for (const root of scene.nodes ?? []) {
    const stack: { index: number; exiting: boolean }[] = [
      { index: root, exiting: false },
    ];
    while (stack.length) {
      const { index, exiting } = stack.pop()!;
      if (estimates.has(index)) continue;
      if (!exiting && visiting.has(index))
        throw new Error("glTF node graph contains a cycle");
      const node = requireIndex(json.nodes, index, "node");
      if (!exiting) {
        visiting.add(index);
        stack.push({ index, exiting: true });
        for (const child of node.children ?? [])
          stack.push({ index: child, exiting: false });
        continue;
      }
      let bytes = 128;
      if (node.mesh !== undefined) {
        let meshBytes = meshEstimates.get(node.mesh);
        if (meshBytes === undefined) {
          const mesh = requireIndex(json.meshes, node.mesh, "mesh");
          meshBytes = mesh.primitives.reduce(
            (sum, primitive) =>
              checkedGeometryBytes(sum + primitiveBytes(primitive)),
            0,
          );
          meshEstimates.set(node.mesh, meshBytes);
        }
        bytes += meshBytes;
      }
      for (const child of node.children ?? [])
        bytes = checkedGeometryBytes(bytes + estimates.get(child)!);
      estimates.set(index, checkedGeometryBytes(bytes));
      visiting.delete(index);
    }
    total = checkedGeometryBytes(total + estimates.get(root)!);
  }
  return total;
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

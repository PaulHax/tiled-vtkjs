import type { Vec3 } from "../../core/geometry";
import type { RtcPrimitiveResult } from "../rtc";
import type { FeatureTable, GeometryFeatureIds } from "../featureMetadata";
import type {
  DecodeTextureTarget,
  DecodeTileRequest,
  DecodedGaussianPrimitive,
  DecodedPointPrimitive,
  DecodedTexture,
} from "./types";

export type BasisMetadata = {
  width: number;
  height: number;
  levels: readonly { byteLength: number }[];
  orientation: string;
  srgb: boolean;
};

export type BasisLevel = {
  width: number;
  height: number;
  data: Uint8Array;
  compressed: boolean;
};

export type DecodeDiagnosticsAccumulator = {
  basisRuntimeInitializationMs: number;
  basisTranscodeMs: number;
  basisTranscodeSamplesMs: number[];
  basisTextures: number;
  basisTarget: DecodeTextureTarget | null;
};

export const monotonicNow = (): number =>
  globalThis.performance?.now?.() ?? Date.now();

export type BasisRuntimeProviderResult = {
  basisEncoder: unknown;
  initializedNow: boolean;
};

export type DecodeTileOptions = {
  readonly featureRtcCenter?: Vec3;
  readonly legacyBatch?: {
    readonly table: FeatureTable;
    readonly bytes: number;
  };
  /** Charge peak temporary and output storage before allocation. */
  reserveMemory?: (byteView: number) => Promise<void>;
  modules?: Record<string, unknown>;
  fetchDependency?: (href: string) => Promise<ArrayBuffer>;
  decodeRasterImage?: (
    payload: Uint8Array,
    mediaType: string,
  ) => Promise<{ rgba: Uint8Array; width: number; height: number }>;
  transcodeBasis?: (
    payload: Uint8Array,
    loadersFormat: "astc-4x4" | "bc7-m5" | "etc2" | "bc3" | "rgba32",
    properties: BasisMetadata,
    imports: Record<string, unknown>,
  ) => Promise<BasisLevel[]>;
  /** Defaults to the loaders.gl Basis codec. */
  basisRuntimeProvider?: (
    imports: Record<string, unknown>,
  ) => Promise<BasisRuntimeProviderResult>;
  now?: () => number;
};

export type ExpandedAccessor = {
  value: ArrayBufferView;
  count?: number;
  type?: string;
  componentType?: number;
};

export type GltfAccessor = {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
  sparse?: unknown;
};

type BufferViewSpec = {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
};

type BufferSpec = {
  arrayBuffer: ArrayBuffer;
  byteOffset: number;
  byteLength: number;
};

type TextureRef = {
  index: number;
  texCoord?: number;
};

export type GltfMaterial = {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorFactor?: number[];
    baseColorTexture?: TextureRef;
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

export type GltfPrimitive = {
  attributes: Record<string, number | ExpandedAccessor>;
  indices?: number | ExpandedAccessor;
  material?: number;
  mode?: number;
  extensions?: Record<string, unknown>;
  targets?: unknown;
};

type MeshSpec = {
  primitives: GltfPrimitive[];
};

export type GltfNode = {
  mesh?: number;
  children?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  skin?: number;
};

type SceneSpec = {
  nodes?: number[];
};

export type GltfImage = {
  uri?: string;
  bufferView?: number;
  mimeType?: string;
};

type TextureSpec = {
  source?: number;
  sampler?: number;
};

type SamplerSpec = {
  magFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
};

export type GltfJson = {
  asset?: { copyright?: unknown };
  extensions?: Record<string, unknown>;
  scene?: number;
  scenes?: SceneSpec[];
  nodes?: GltfNode[];
  meshes?: MeshSpec[];
  accessors?: GltfAccessor[];
  buffers?: { uri?: string }[];
  bufferViews?: BufferViewSpec[];
  images?: GltfImage[];
  textures?: TextureSpec[];
  samplers?: SamplerSpec[];
  materials?: GltfMaterial[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
};

export type ParsedGltf = {
  json: GltfJson;
  buffers: BufferSpec[];
};

export type TextureResult = {
  texture: DecodedTexture;
  orientation: string;
  sourceColorSpace: "srgb" | "linear";
};

type UnresolvedPrimitive = {
  kind: "mesh";
  rtc: RtcPrimitiveResult;
  colors?: Float32Array;
  materialIndex?: number;
  features?: readonly GeometryFeatureIds[];
};

export type PendingPrimitive =
  | UnresolvedPrimitive
  | DecodedGaussianPrimitive
  | DecodedPointPrimitive;

export const GLB_MAGIC = 0x46546c67;
export const GLB_JSON_CHUNK = 0x4e4f534a;
export const COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};
export const COMPONENT_BYTES: Readonly<Record<number, number>> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

export const decodeSource = (pendingRequest: DecodeTileRequest): string =>
  pendingRequest.stageTilesetContent?.path ??
  (pendingRequest.requestPolicy
    ? "tileset.content"
    : pendingRequest.contentUrl);

export const requireIndex = <T>(
  items: readonly T[] | undefined,
  itemIndex: number,
  caption: string,
): T => {
  const inputValue = items?.[itemIndex];
  if (!inputValue) throw new Error(`No ${caption} at index ${itemIndex}`);
  return inputValue;
};

export const hasExtension = (
  documentJson: GltfJson,
  extension: string,
): boolean =>
  !!(
    documentJson.extensionsUsed?.includes(extension) ||
    documentJson.extensionsRequired?.includes(extension)
  );

export type DecodeContext = Readonly<{
  gltf: ParsedGltf;
  request: DecodeTileRequest;
  options: DecodeTileOptions;
  modules: Record<string, unknown>;
  diagnostics: DecodeDiagnosticsAccumulator;
  /** Cache by image and sampler across material boundaries. */
  textureCache: Map<string, Promise<TextureResult>>;
}>;

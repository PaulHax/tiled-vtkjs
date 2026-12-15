import { parse } from "@loaders.gl/core";
import { BasisLoader } from "@loaders.gl/textures";
import { loadLibrary } from "@loaders.gl/worker-utils";
import { read as readKtx2 } from "ktx-parse";
import { capabilityTarget, loadersBasisFormat } from "./capabilities";
import type {
  CompressedTextureFormat,
  DecodeTextureTarget,
  DecodeTileRequest,
  SerializableSampler,
} from "./types";
import {
  decodeDataUri,
  dependencyUrl,
  fetchManagedDependency,
} from "./gltfDependencies";
import {
  type BasisLevel,
  type BasisMetadata,
  type BasisRuntimeProviderResult,
  type DecodeContext,
  type DecodeTileOptions,
  type GltfImage,
  type GltfJson,
  monotonicNow,
  type ParsedGltf,
  requireIndex,
  type TextureResult,
} from "./gltfTypes";

const MAG_FILTERS = new Set([9728, 9729]);
const MIN_FILTERS = new Set([9728, 9729, 9984, 9985, 9986, 9987]);
const WRAP_MODES = new Set([33071, 33648, 10497]);

const validatedSamplerValue = <T extends number>(
  option: number | undefined,
  fallback: T,
  allowed: ReadonlySet<number>,
  caption: string,
): T => {
  const resolved = option ?? fallback;
  if (!allowed.has(resolved)) {
    throw new Error(`glTF sampler rejects ${caption} = ${resolved}`);
  }
  return resolved as T;
};

export const copyArrayBuffer = (data: Uint8Array): ArrayBuffer =>
  new Uint8Array(data).buffer;

const decodeRaster = async (
  payload: Uint8Array,
  mimeType: string,
): Promise<{ rgba: Uint8Array; width: number; height: number }> => {
  if (
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas !== "function"
  ) {
    throw new Error(
      "Raster decoding requires createImageBitmap and OffscreenCanvas",
    );
  }
  // Blob requires an ordinary buffer.
  const imageBitmap = await createImageBitmap(
    new Blob(
      [
        payload.buffer instanceof ArrayBuffer
          ? (payload as Uint8Array<ArrayBuffer>)
          : copyArrayBuffer(payload),
      ],
      { type: mimeType },
    ),
  );
  try {
    const renderCanvas = new OffscreenCanvas(
      imageBitmap.width,
      imageBitmap.height,
    );
    const ctx = renderCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("OffscreenCanvas has no 2D context");
    ctx.drawImage(imageBitmap, 0, 0);
    const image = ctx.getImageData(0, 0, imageBitmap.width, imageBitmap.height);
    return {
      rgba: new Uint8Array(
        image.data.buffer,
        image.data.byteOffset,
        image.data.byteLength,
      ),
      width: imageBitmap.width,
      height: imageBitmap.height,
    };
  } finally {
    imageBitmap.close();
  }
};

const defaultBasisTranscoder = async (
  payload: Uint8Array,
  loadersFormat: "astc-4x4" | "bc7-m5" | "etc2" | "bc3" | "rgba32",
  _metadata: BasisMetadata,
  imports: Record<string, unknown>,
): Promise<BasisLevel[]> => {
  const output = (await parse(copyArrayBuffer(payload), BasisLoader, {
    core: {
      worker: false,
      CDN: null,
      useLocalLibraries: true,
      mimeType: "image/ktx2",
    },
    modules: imports,
    basis: {
      format: loadersFormat,
      containerFormat: "auto",
      module: "encoder",
    },
  })) as unknown;
  if (!Array.isArray(output) || !Array.isArray(output[0])) {
    throw new Error("Basis returned a malformed mip chain");
  }
  return output[0].map((item: unknown, level: number) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Malformed Basis mip level ${level}`);
    }
    const option = item as {
      width?: unknown;
      height?: unknown;
      data?: unknown;
      compressed?: unknown;
    };
    if (
      typeof option.width !== "number" ||
      typeof option.height !== "number" ||
      !(option.data instanceof Uint8Array) ||
      typeof option.compressed !== "boolean"
    ) {
      throw new Error(`Unexpected layout for Basis mip ${level}`);
    }
    return {
      width: option.width,
      height: option.height,
      data: option.data.slice(),
      compressed: option.compressed,
    };
  });
};

let basisReady: Promise<unknown> | null = null;

const startBasis = async (
  imports: Record<string, unknown>,
): Promise<unknown> => {
  if (imports.basisEncoder) return imports.basisEncoder;
  const wrapperUrl = imports["basis_encoder.js"];
  const wasmUrl = imports["basis_encoder.wasm"];
  if (typeof wrapperUrl !== "string" || typeof wasmUrl !== "string") {
    throw new Error("Basis requires wrapper and WASM URLs");
  }
  const decoderOptions = {
    useLocalLibraries: false,
    CDN: null,
    modules: imports,
  };
  const [loadedFactory, wasmBinary] = await Promise.all([
    loadLibrary(wrapperUrl, "textures", decoderOptions),
    loadLibrary(wasmUrl, "textures", decoderOptions),
  ]);
  const installedFactory = (globalThis as { BASIS?: unknown }).BASIS;
  const createRuntime = loadedFactory ?? installedFactory;
  if (typeof createRuntime !== "function") {
    throw new Error("Basis encoder factory is unavailable");
  }
  const codecRuntime = (await createRuntime({ wasmBinary })) as {
    BasisFile?: unknown;
    KTX2File?: unknown;
    BasisEncoder?: unknown;
    initializeBasis?: () => void;
  };
  if (!codecRuntime || typeof codecRuntime.KTX2File !== "function") {
    throw new Error("Basis encoder lacks KTX2File support");
  }
  codecRuntime.initializeBasis?.();
  return {
    BasisFile: codecRuntime.BasisFile,
    KTX2File: codecRuntime.KTX2File,
    BasisEncoder: codecRuntime.BasisEncoder,
  };
};

const getBasisRuntime = async (
  imports: Record<string, unknown>,
): Promise<BasisRuntimeProviderResult> => {
  if (imports.basisEncoder) {
    return { basisEncoder: imports.basisEncoder, initializedNow: false };
  }
  const justInitialized = basisReady === null;
  if (justInitialized) basisReady = startBasis(imports);
  try {
    return {
      basisEncoder: await basisReady!,
      initializedNow: justInitialized,
    };
  } catch (cause) {
    if (justInitialized) basisReady = null;
    throw cause;
  }
};

const encodedPixels = async (
  asset: ParsedGltf,
  image: GltfImage,
  pendingRequest: DecodeTileRequest,
  fetchDependency: (href: string) => Promise<ArrayBuffer>,
): Promise<{ bytes: Uint8Array; mediaType?: string }> => {
  if (image.bufferView !== undefined) {
    const currentView = requireIndex(
      asset.json.bufferViews,
      image.bufferView,
      "embedded image bufferView",
    );
    const storage = requireIndex(
      asset.buffers,
      currentView.buffer,
      "image buffer",
    );
    const start = storage.byteOffset + (currentView.byteOffset ?? 0);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(currentView.byteLength) ||
      currentView.byteLength < 0 ||
      start < storage.byteOffset ||
      start + currentView.byteLength >
        storage.byteOffset + storage.byteLength ||
      start + currentView.byteLength > storage.arrayBuffer.byteLength
    ) {
      throw new Error("glTF image lies outside its buffer");
    }
    return {
      bytes: new Uint8Array(
        storage.arrayBuffer,
        start,
        currentView.byteLength,
      ).slice(),
      ...(image.mimeType ? { mediaType: image.mimeType } : {}),
    };
  }
  if (image.uri) {
    const inlineData = decodeDataUri(image.uri);
    if (inlineData) return inlineData;
    const href = dependencyUrl(pendingRequest, image.uri);
    return {
      bytes: new Uint8Array(await fetchDependency(href)),
      ...(image.mimeType ? { mediaType: image.mimeType } : {}),
    };
  }
  throw new Error("glTF image needs a bufferView or URI");
};

const resolveSampler = (
  documentJson: GltfJson,
  samplerIndex: number | undefined,
): SerializableSampler => {
  const textureSampler =
    samplerIndex === undefined
      ? undefined
      : requireIndex(documentJson.samplers, samplerIndex, "sampler");
  return {
    magFilter: validatedSamplerValue(
      textureSampler?.magFilter,
      9729,
      MAG_FILTERS,
      "magFilter",
    ),
    minFilter: validatedSamplerValue(
      textureSampler?.minFilter,
      9987,
      MIN_FILTERS,
      "minFilter",
    ),
    wrapS: validatedSamplerValue(
      textureSampler?.wrapS,
      10497,
      WRAP_MODES,
      "wrapS",
    ),
    wrapT: validatedSamplerValue(
      textureSampler?.wrapT,
      10497,
      WRAP_MODES,
      "wrapT",
    ),
  };
};

const readOrientation = (value: string | Uint8Array | undefined): string => {
  let orientation =
    value instanceof Uint8Array
      ? new TextDecoder().decode(value)
      : (value ?? "rd");
  while (orientation.endsWith("\0")) orientation = orientation.slice(0, -1);
  if (!/^[rl][du]$/u.test(orientation)) {
    throw new Error(`Unknown KTXorientation ${orientation}`);
  }
  return orientation;
};

const basisMetadata = (byteView: Uint8Array): BasisMetadata => {
  const ktx = readKtx2(byteView);
  const description = ktx.dataFormatDescriptor[0];
  if (!description) throw new Error("KTX2 has no data format descriptor");
  const properties: BasisMetadata = {
    width: ktx.pixelWidth,
    height: ktx.pixelHeight,
    levels: ktx.levels.map((level) => ({
      byteLength: level.levelData.byteLength,
    })),
    orientation: readOrientation(ktx.keyValue.KTXorientation),
    srgb: description.transferFunction === 2,
  };
  if (
    !Number.isInteger(properties.width) ||
    !Number.isInteger(properties.height) ||
    properties.width <= 0 ||
    properties.height <= 0 ||
    properties.levels.length === 0
  ) {
    throw new Error("KTX2 needs positive dimensions and at least one mip");
  }
  return properties;
};

const decodeMipLevels = async (
  byteView: Uint8Array,
  properties: BasisMetadata,
  destination: DecodeTextureTarget,
  { options: settings, modules, diagnostics }: DecodeContext,
): Promise<BasisLevel[]> => {
  const transcode = settings.transcodeBasis ?? defaultBasisTranscoder;
  const timestamp = settings.now ?? monotonicNow;
  const getRuntime =
    settings.basisRuntimeProvider ??
    (settings.transcodeBasis ? null : getBasisRuntime);
  let codecModules = modules;
  if (getRuntime) {
    const runtimeStarted = timestamp();
    const codecRuntime = await getRuntime(modules);
    const runtimeElapsed = Math.max(0, timestamp() - runtimeStarted);
    if (codecRuntime.initializedNow) {
      diagnostics.basisRuntimeInitializationMs += runtimeElapsed;
    }
    codecModules = {
      ...modules,
      basisEncoder: codecRuntime.basisEncoder,
    };
  }
  const started = timestamp();
  const lods = await transcode(
    byteView,
    loadersBasisFormat(destination),
    properties,
    codecModules,
  );
  const elapsed = Math.max(0, timestamp() - started);
  diagnostics.basisTranscodeMs += elapsed;
  diagnostics.basisTranscodeSamplesMs.push(elapsed);
  diagnostics.basisTextures += 1;
  diagnostics.basisTarget = destination;
  if (lods.length !== properties.levels.length) {
    throw new Error("Basis transcode changed the mip count");
  }
  return lods;
};

const decodeKtx2 = async (
  byteView: Uint8Array,
  textureSampler: SerializableSampler,
  ctx: DecodeContext,
): Promise<TextureResult> => {
  const properties = basisMetadata(byteView);
  await ctx.options.reserveMemory?.(
    properties.width * properties.height * 4 * 2,
  );
  const destination =
    ctx.request.prepareMeshPages &&
    (properties.width % 4 || properties.height % 4)
      ? "rgba"
      : capabilityTarget(ctx.request.textureCapabilities);
  const levels = await decodeMipLevels(byteView, properties, destination, ctx);
  const sourceColorSpace = properties.srgb ? "srgb" : "linear";
  if (destination === "rgba") {
    const baseValue = levels[0]!;
    if (
      baseValue.compressed ||
      baseValue.data.byteLength !== properties.width * properties.height * 4
    ) {
      throw new Error("Basis fallback returned incomplete RGBA32 data");
    }
    return {
      texture: {
        kind: "rgba",
        rgba: baseValue.data.slice(),
        width: properties.width,
        height: properties.height,
        colorSpace: "srgb",
        sampler: textureSampler,
      },
      orientation: properties.orientation,
      sourceColorSpace,
    };
  }
  if (levels.some((level) => !level.compressed)) {
    throw new Error("Native Basis output contains an uncompressed mip");
  }
  return {
    texture: {
      kind: "compressed",
      format: destination as CompressedTextureFormat,
      width: properties.width,
      height: properties.height,
      colorSpace: "srgb",
      levels: levels.map((level, itemIndex) => ({
        // Ignore block padding when reporting KTX dimensions.
        width: Math.max(1, properties.width >> itemIndex),
        height: Math.max(1, properties.height >> itemIndex),
        data: level.data.slice(),
      })),
      sampler: textureSampler,
      capabilityKey: ctx.request.textureCapabilities.capabilityKey,
    },
    orientation: properties.orientation,
    sourceColorSpace,
  };
};

const readRasterDimensions = (
  byteView: Uint8Array,
): readonly [number, number] | null => {
  const payload = new DataView(
    byteView.buffer,
    byteView.byteOffset,
    byteView.byteLength,
  );
  if (
    byteView.length >= 24 &&
    payload.getUint32(0) === 0x89504e47 &&
    payload.getUint32(4) === 0x0d0a1a0a
  ) {
    return [payload.getUint32(16), payload.getUint32(20)];
  }
  if (byteView[0] !== 0xff || byteView[1] !== 0xd8) return null;
  for (let cursor = 2; cursor + 4 < byteView.length;) {
    if (byteView[cursor] !== 0xff) return null;
    const marker = byteView[cursor + 1]!;
    if (marker === 0xff) {
      cursor += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = payload.getUint16(cursor + 2);
    if (length < 2 || cursor + 2 + length > byteView.length) return null;
    if (
      [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
        0xcf,
      ].includes(marker) &&
      length >= 7
    ) {
      return [payload.getUint16(cursor + 7), payload.getUint16(cursor + 5)];
    }
    cursor += length + 2;
  }
  return null;
};

const readRasterTexture = async (
  byteView: Uint8Array,
  mimeType: string | undefined,
  textureSampler: SerializableSampler,
  settings: DecodeTileOptions,
): Promise<TextureResult> => {
  const size = readRasterDimensions(byteView);
  if (size) await settings.reserveMemory?.(size[0] * size[1] * 4 * 3);
  const decodedData = await (settings.decodeRasterImage ?? decodeRaster)(
    byteView,
    mimeType ?? "application/octet-stream",
  );
  if (
    !Number.isInteger(decodedData.width) ||
    !Number.isInteger(decodedData.height) ||
    decodedData.width <= 0 ||
    decodedData.height <= 0 ||
    decodedData.rgba.byteLength !== decodedData.width * decodedData.height * 4
  ) {
    throw new Error("Raster decoder returned invalid RGBA data");
  }
  if (!size) await settings.reserveMemory?.(decodedData.rgba.byteLength * 3);
  return {
    texture: {
      kind: "rgba",
      rgba: decodedData.rgba,
      width: decodedData.width,
      height: decodedData.height,
      colorSpace: "srgb",
      sampler: textureSampler,
    },
    orientation: "rd",
    sourceColorSpace: "srgb",
  };
};

export const decodeTexture = async (
  textureIndex: number,
  ctx: DecodeContext,
): Promise<TextureResult> => {
  const { gltf, request: pendingRequest, options: settings } = ctx;
  const imageTexture = requireIndex(
    gltf.json.textures,
    textureIndex,
    "texture",
  );
  const image = requireIndex(
    gltf.json.images,
    imageTexture.source ?? -1,
    "image",
  );
  const { bytes: byteView, mediaType } = await encodedPixels(
    gltf,
    image,
    pendingRequest,
    (href) => fetchManagedDependency(pendingRequest, href, settings),
  );
  const textureSampler = resolveSampler(gltf.json, imageTexture.sampler);
  const mimeType = image.mimeType ?? mediaType;
  return mimeType === "image/ktx2"
    ? decodeKtx2(byteView, textureSampler, ctx)
    : readRasterTexture(byteView, mimeType, textureSampler, settings);
};

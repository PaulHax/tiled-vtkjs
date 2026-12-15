import type { RtcPrimitiveResult } from "../rtc";
import type { DecodedMaterial, SerializableMaterial } from "./types";
import { decodeTexture } from "./gltfTextures";
import {
  type DecodeContext,
  type GltfMaterial,
  requireIndex,
  type TextureResult,
} from "./gltfTypes";

export const normalizeTextureCoordinates = (
  textureCoordinates: Float32Array | undefined,
  orientation: string,
): void => {
  if (!/^[rl][du]$/u.test(orientation)) {
    throw new Error(`Cannot decode texture orientation ${orientation}`);
  }
  if (!textureCoordinates || orientation === "rd") return;
  for (let cursor = 0; cursor < textureCoordinates.length; cursor += 2) {
    if (orientation[0] === "l")
      textureCoordinates[cursor] = 1 - textureCoordinates[cursor]!;
    if (orientation[1] === "u")
      textureCoordinates[cursor + 1] = 1 - textureCoordinates[cursor + 1]!;
  }
};

const materialProperties = (
  surfaceMaterial: GltfMaterial | undefined,
): SerializableMaterial => {
  const pbr = surfaceMaterial?.pbrMetallicRoughness;
  return {
    version: 1,
    kind: "gltf-material",
    ...(surfaceMaterial?.name ? { name: surfaceMaterial.name } : {}),
    alphaMode:
      surfaceMaterial?.alphaMode === "MASK" ||
      surfaceMaterial?.alphaMode === "BLEND"
        ? surfaceMaterial.alphaMode
        : "OPAQUE",
    alphaCutoff: surfaceMaterial?.alphaCutoff ?? 0.5,
    doubleSided: surfaceMaterial?.doubleSided ?? false,
    unlit: surfaceMaterial?.extensions?.KHR_materials_unlit !== undefined,
    metallicFactor: pbr?.metallicFactor ?? 1,
    roughnessFactor: pbr?.roughnessFactor ?? 1,
    emissiveFactor: [
      surfaceMaterial?.emissiveFactor?.[0] ?? 0,
      surfaceMaterial?.emissiveFactor?.[1] ?? 0,
      surfaceMaterial?.emissiveFactor?.[2] ?? 0,
    ],
  };
};

const decodeSharedTexture = (
  textureIndex: number,
  ctx: DecodeContext,
): Promise<TextureResult> => {
  const descriptor = requireIndex(
    ctx.gltf.json.textures,
    textureIndex,
    "texture",
  );
  const key = `${descriptor.source ?? -1}:${descriptor.sampler ?? -1}`;
  const cached = ctx.textureCache.get(key);
  if (cached) return cached;
  const decoding = decodeTexture(textureIndex, ctx);
  ctx.textureCache.set(key, decoding);
  return decoding;
};

export const materialFor = async (
  materialIndex: number | undefined,
  meshPrimitive: RtcPrimitiveResult,
  ctx: DecodeContext,
): Promise<DecodedMaterial> => {
  const surfaceMaterial =
    materialIndex === undefined
      ? undefined
      : requireIndex(ctx.gltf.json.materials, materialIndex, "material");
  const factor = surfaceMaterial?.pbrMetallicRoughness?.baseColorFactor ?? [
    1, 1, 1, 1,
  ];
  if (factor.length !== 4 || !factor.every(Number.isFinite)) {
    throw new Error("glTF baseColorFactor needs four finite values");
  }
  const baseTint = [...factor] as [number, number, number, number];
  const raw = materialProperties(surfaceMaterial);
  const textureInfo = surfaceMaterial?.pbrMetallicRoughness?.baseColorTexture;
  if (!textureInfo) return { baseColorFactor: baseTint, raw };
  const decoded = await decodeSharedTexture(textureInfo.index, ctx);
  raw.baseColorTexture = {
    texture: textureInfo.index,
    texCoord: textureInfo.texCoord ?? 0,
    orientation: decoded.orientation,
    sourceColorSpace: decoded.sourceColorSpace,
  };
  normalizeTextureCoordinates(meshPrimitive.uvs, decoded.orientation);
  return { baseColorFactor: baseTint, baseColorTexture: decoded.texture, raw };
};

import { orderTileForProgressiveDrawing } from "../../core/pointProgressiveOrder";
import { MAX_TILESET_CONTENT_BYTES } from "../tilesetLimits";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";
import type { Mat4 } from "../../core/mat4";
import { flattenPointsToRtc } from "../rtc";
import type { GeometryFeatureIds } from "../featureMetadata";
import type { DecodedPointPrimitive } from "./types";
import { accessorIndices, vertexColors } from "./gltfAccessors";
import type { GltfMaterial, GltfPrimitive, ParsedGltf } from "./gltfTypes";

const linearToSrgbByte = (linear: number): number =>
  Math.round(
    255 *
      (linear <= 0.0031308
        ? linear * 12.92
        : 1.055 * linear ** (1 / 2.4) - 0.055),
  );

export const pointPrimitive = (
  asset: ParsedGltf,
  meshPrimitive: GltfPrimitive,
  vertexPositions: Float32Array,
  surfaceMaterial: GltfMaterial | undefined,
  sceneTransform: Mat4,
  worldPosition: Mat4,
  filePath: string,
  mapFeatures?: readonly GeometryFeatureIds[],
): DecodedPointPrimitive => {
  if (surfaceMaterial?.pbrMetallicRoughness?.baseColorTexture) {
    throw new TilesetUnsupportedError("textured glTF POINTS", filePath);
  }
  const base = surfaceMaterial?.pbrMetallicRoughness?.baseColorFactor ?? [
    1, 1, 1, 1,
  ];
  if (
    base.length !== 4 ||
    base.some((item) => !Number.isFinite(item) || item < 0 || item > 1)
  ) {
    throw new TilesetValidationError(
      filePath,
      "glTF POINTS require four color factors between zero and one",
    );
  }
  const indexData = accessorIndices(meshPrimitive.indices, asset);
  const numVertices = vertexPositions.length / 3;
  const pointCount = indexData?.length ?? numVertices;
  if (pointCount === 0 || pointCount * 15 > MAX_TILESET_CONTENT_BYTES) {
    throw new TilesetValidationError(
      filePath,
      "glTF POINTS need a positive count within the tile budget",
    );
  }
  const palette = vertexColors(
    meshPrimitive.attributes.COLOR_0,
    asset,
    numVertices,
  );
  const hasAlpha =
    surfaceMaterial?.alphaMode === "MASK" ||
    surfaceMaterial?.alphaMode === "BLEND";
  if (
    surfaceMaterial?.alphaMode === "MASK" &&
    (surfaceMaterial.alphaCutoff ?? 0.5) > 1
  ) {
    throw new TilesetUnsupportedError("prepared point alpha", filePath);
  }
  const pointPositions = indexData
    ? new Float32Array(pointCount * 3)
    : vertexPositions;
  const channels = new Uint8Array(pointCount * 3);
  for (let itemIndex = 0; itemIndex < pointCount; itemIndex += 1) {
    const currentVertex = indexData?.[itemIndex] ?? itemIndex;
    if (
      !Number.isSafeInteger(currentVertex) ||
      currentVertex >= numVertices ||
      currentVertex < 0
    ) {
      throw new TilesetValidationError(
        filePath,
        "glTF POINTS index exceeds POSITION count",
      );
    }
    if (hasAlpha && (palette?.[currentVertex * 4 + 3] ?? 1) * base[3]! !== 1) {
      throw new TilesetUnsupportedError("prepared point alpha", filePath);
    }
    for (let dimension = 0; dimension < 3; dimension += 1) {
      if (indexData)
        pointPositions[itemIndex * 3 + dimension] =
          vertexPositions[currentVertex * 3 + dimension]!;
      channels[itemIndex * 3 + dimension] = linearToSrgbByte(
        (palette?.[currentVertex * 4 + dimension] ?? 1) * base[dimension]!,
      );
    }
  }
  const rtc = flattenPointsToRtc(pointPositions, sceneTransform, worldPosition);
  if (rtc.positions.some((item) => !Number.isFinite(item))) {
    throw new TilesetValidationError(
      filePath,
      "glTF POINTS exceed renderer precision",
    );
  }
  return {
    kind: "points",
    ...orderTileForProgressiveDrawing(
      {
        ...rtc,
        pointCount,
        rgb: channels,
        ...(mapFeatures
          ? {
              sourcePointIndices: indexData
                ? Uint32Array.from(indexData)
                : Uint32Array.from(
                    { length: pointCount },
                    (_, itemIndex) => itemIndex,
                  ),
            }
          : {}),
      },
      filePath,
    ),
    ...(mapFeatures ? { features: mapFeatures } : {}),
  };
};

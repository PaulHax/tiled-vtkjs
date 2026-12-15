import {
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";
import { IDENTITY, type Mat4 } from "../../core/mat4";
import type { Vec3 } from "../../core/geometry";
import {
  flattenPrimitiveToRtc,
  multiplyMat4,
  Y_UP_TO_Z_UP,
  type RtcPrimitiveResult,
} from "../rtc";
import { readLegacyMeshFeature, readMeshFeatures } from "./meshFeatures";
import type { FeatureTable } from "../featureMetadata";
import { decodeGaussian, GAUSSIAN_EXTENSION } from "./gaussian";
import {
  decodeSpzGaussian,
  SPZ_EXTENSION,
  SPLAT_OPACITY_EXTENSION,
} from "./spz";
import type { DecodeTileRequest } from "./types";
import { TileDecodeError } from "./types";
import {
  accessorFloats,
  accessorIndices,
  nodeMatrix,
  triangulateStrip,
  vertexColors,
} from "./gltfAccessors";
import { pointPrimitive } from "./gltfPoints";
import {
  type GltfJson,
  hasExtension,
  type ParsedGltf,
  type PendingPrimitive,
  requireIndex,
} from "./gltfTypes";

const X_TO_Z: Mat4 = [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1];

export const gltfUpAxisTransform = (
  pendingRequest: DecodeTileRequest,
): readonly number[] => {
  switch (pendingRequest.gltfUpAxis) {
    case "X":
      return X_TO_Z;
    case "Z":
      return IDENTITY;
    default:
      return Y_UP_TO_Z_UP;
  }
};

export const gltfRtcCenter = (
  asset: GltfJson,
  filePath: string,
): Vec3 | undefined => {
  const relativeCenter = asset.extensions?.CESIUM_RTC;
  if (relativeCenter === undefined) return undefined;
  const midpoint =
    relativeCenter &&
    typeof relativeCenter === "object" &&
    "center" in relativeCenter
      ? relativeCenter.center
      : undefined;
  if (
    !Array.isArray(midpoint) ||
    midpoint.length !== 3 ||
    !midpoint.every(Number.isFinite)
  )
    throw new TileDecodeError(
      filePath,
      "decode",
      "Expected three finite values in CESIUM_RTC.center",
    );
  return [midpoint[0], midpoint[1], midpoint[2]] as Vec3;
};

const decodeHalf = (bits: number) => {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
};

const opacitySource = (
  extension: unknown,
  authored: GltfJson,
  gltf: ParsedGltf,
  count: number,
): Parameters<typeof decodeSpzGaussian>[0]["opacity"] => {
  if (!extension || typeof extension !== "object") return;
  return {
    extension: extension as Record<string, unknown>,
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
        descriptor.componentType !== (encoding === "float32" ? 5126 : 5123) ||
        (descriptor.normalized === true) !== normalized ||
        descriptor.count !== count
      )
        throw new Error("EXT_splat_opacity accessor has the wrong layout");
      const values = accessorFloats(index, "SCALAR", gltf, normalized)!;
      return encoding === "float16"
        ? Float32Array.from(values, decodeHalf)
        : values;
    },
  };
};

export const applySceneRtc = async (
  asset: ParsedGltf,
  authored: GltfJson,
  sceneTransform: Mat4,
  tileUri: string,
  tilePath: string,
  metadataTables?: readonly FeatureTable[],
  legacyBatch?: FeatureTable,
): Promise<PendingPrimitive[]> => {
  const viewer = requireIndex(
    asset.json.scenes,
    asset.json.scene ?? 0,
    "selected glTF scene",
  );
  const inFlight: PendingPrimitive[] = [];
  const ancestors = new Set<number>();
  const visitNode = async (
    nodeIndex: number,
    parentNode: readonly number[],
  ): Promise<void> => {
    if (ancestors.has(nodeIndex))
      throw new Error("Cycle in the glTF node hierarchy");
    const node = requireIndex(asset.json.nodes, nodeIndex, "node");
    ancestors.add(nodeIndex);
    const worldPosition = multiplyMat4(parentNode, nodeMatrix(node));
    if (node.mesh !== undefined) {
      const meshData = requireIndex(asset.json.meshes, node.mesh, "mesh");
      for (const [
        primitiveIndex,
        meshPrimitive,
      ] of meshData.primitives.entries()) {
        const sourcePrimitive =
          authored.meshes?.[node.mesh]?.primitives[primitiveIndex];
        const splatExtension =
          sourcePrimitive?.extensions?.[GAUSSIAN_EXTENSION];
        if (splatExtension !== undefined) {
          if (
            node.skin !== undefined ||
            sourcePrimitive?.targets !== undefined
          ) {
            throw new TileDecodeError(
              tileUri,
              "profile",
              `${GAUSSIAN_EXTENSION}: skinning and morph targets are not supported`,
            );
          }
          const extensionData = splatExtension as Record<string, unknown>;
          const extensions = extensionData?.extensions as
            | Record<string, unknown>
            | undefined;
          if (extensions?.[SPZ_EXTENSION] !== undefined) {
            if (
              meshPrimitive.mode !== 0 ||
              meshPrimitive.indices !== undefined
            ) {
              throw new TileDecodeError(
                tileUri,
                "profile",
                `${SPZ_EXTENSION} only accepts POINTS without indices`,
              );
            }
            const compressed = extensions[SPZ_EXTENSION] as {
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
                `${SPZ_EXTENSION}: invalid bufferView`,
              );
            }
            const currentView = requireIndex(
              asset.json.bufferViews,
              compressed.bufferView as number,
              "compressed SPZ bufferView",
            );
            const storage = requireIndex(
              asset.buffers,
              currentView.buffer,
              "compressed SPZ buffer",
            );
            const cursor = storage.byteOffset + (currentView.byteOffset ?? 0);
            if (
              !Number.isSafeInteger(cursor) ||
              !Number.isSafeInteger(currentView.byteLength) ||
              cursor < storage.byteOffset ||
              currentView.byteLength <= 0 ||
              cursor + currentView.byteLength >
                storage.byteOffset + storage.byteLength ||
              cursor + currentView.byteLength > storage.arrayBuffer.byteLength
            ) {
              throw new TileDecodeError(
                tileUri,
                "decode",
                `${SPZ_EXTENSION} bufferView exceeds its buffer`,
              );
            }
            const positionAccessor = sourcePrimitive?.attributes.POSITION;
            if (typeof positionAccessor !== "number")
              throw new Error(`${SPZ_EXTENSION}: no POSITION accessor`);
            const location = requireIndex(
              authored.accessors,
              positionAccessor,
              "SPZ position accessor",
            );
            for (const referenceValue of Object.values(
              sourcePrimitive!.attributes,
            )) {
              if (
                typeof referenceValue !== "number" ||
                requireIndex(
                  authored.accessors,
                  referenceValue,
                  "SPZ attribute",
                ).count !== location.count
              ) {
                throw new Error(
                  `${SPZ_EXTENSION}: inconsistent attribute counts`,
                );
              }
            }
            const opacity = extensions[SPLAT_OPACITY_EXTENSION];
            inFlight.push(
              await decodeSpzGaussian({
                bytes: new Uint8Array(
                  storage.arrayBuffer,
                  cursor,
                  currentView.byteLength,
                ),
                extension: extensionData,
                count: location.count,
                modelToScene: multiplyMat4(sceneTransform, worldPosition),
                tileUri,
                opacity: opacitySource(
                  opacity,
                  authored,
                  asset,
                  location.count,
                ),
              }),
            );
            continue;
          }
          inFlight.push(
            decodeGaussian({
              extension: splatExtension,
              mode: meshPrimitive.mode,
              indexed: meshPrimitive.indices !== undefined,
              attributeNames: Object.keys(meshPrimitive.attributes),
              modelToScene: multiplyMat4(sceneTransform, worldPosition),
              tileUri,
              readAttribute: (attributeName, expectedType, encodings) => {
                const referenceValue =
                  sourcePrimitive?.attributes[attributeName];
                if (typeof referenceValue !== "number") {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: no accessor for ${attributeName}`,
                  );
                }
                const description = requireIndex(
                  authored.accessors,
                  referenceValue,
                  attributeName,
                );
                if (
                  !Number.isSafeInteger(description.count) ||
                  description.count <= 0 ||
                  description.sparse !== undefined
                ) {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: ${attributeName} needs a nonempty, dense accessor`,
                  );
                }
                if (
                  description.type !== expectedType ||
                  !encodings.some(
                    (encoding) =>
                      description.componentType === encoding.componentType &&
                      (description.normalized === true) === encoding.normalized,
                  )
                ) {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: unsupported ${attributeName} accessor encoding`,
                  );
                }
                if (
                  attributeName === "POSITION" &&
                  description.componentType !== 5126 &&
                  !hasExtension(authored, "KHR_mesh_quantization")
                ) {
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: enable KHR_mesh_quantization for integer POSITION`,
                  );
                }
                const items = accessorFloats(
                  meshPrimitive.attributes[attributeName],
                  expectedType,
                  asset,
                  description.normalized,
                );
                if (!items)
                  throw new Error(
                    `${GAUSSIAN_EXTENSION}: no attribute for ${attributeName}`,
                  );
                return items;
              },
            }),
          );
          continue;
        }
        const mode = meshPrimitive.mode ?? 4;
        if (![0, 4, 5].includes(mode)) {
          throw new Error(
            "glTF mode must be POINTS, TRIANGLES or TRIANGLE_STRIP",
          );
        }
        const authoredAttributes = sourcePrimitive?.attributes;
        const isNormalized = (attribute: string): boolean => {
          const itemIndex = authoredAttributes?.[attribute];
          return (
            typeof itemIndex === "number" &&
            authored.accessors?.[itemIndex]?.normalized === true
          );
        };
        const vertexPositions = accessorFloats(
          meshPrimitive.attributes.POSITION,
          "VEC3",
          asset,
          isNormalized("POSITION"),
        );
        if (!vertexPositions) throw new Error("glTF primitive lacks POSITION");
        const normalData = accessorFloats(
          meshPrimitive.attributes.NORMAL,
          "VEC3",
          asset,
          isNormalized("NORMAL"),
        );
        const surfaceMaterial =
          meshPrimitive.material === undefined
            ? undefined
            : requireIndex(
                asset.json.materials,
                meshPrimitive.material,
                "material",
              );
        const numVertices = vertexPositions.length / 3;
        const featureInfo = sourcePrimitive?.extensions?.EXT_mesh_features;
        const meshFeatures =
          metadataTables && featureInfo !== undefined
            ? readMeshFeatures(
                featureInfo,
                numVertices,
                metadataTables,
                (attributeName) => {
                  const referenceValue =
                    meshPrimitive.attributes[attributeName];
                  const filePath =
                    "extensions.EXT_mesh_features." + attributeName;
                  if (referenceValue === undefined)
                    throw new TilesetValidationError(
                      filePath,
                      "no accessor for feature IDs",
                    );
                  const authoredIndex = authoredAttributes?.[attributeName];
                  const attributeAccessor =
                    typeof authoredIndex === "number"
                      ? authored.accessors?.[authoredIndex]
                      : undefined;
                  if (
                    attributeAccessor?.normalized ||
                    attributeAccessor?.type !== "SCALAR"
                  )
                    throw new TilesetValidationError(
                      filePath,
                      "expected an unnormalized SCALAR accessor",
                    );
                  if (attributeAccessor.componentType === 5126)
                    return accessorFloats(referenceValue, "SCALAR", asset)!;
                  return accessorIndices(referenceValue, asset)!;
                },
              )
            : undefined;
        const batchIds = legacyBatch
          ? readLegacyMeshFeature(
              asset,
              authored,
              meshPrimitive,
              sourcePrimitive,
              numVertices,
              legacyBatch,
              tilePath + ".gltf._BATCHID",
            )
          : undefined;
        const features = meshFeatures ?? (batchIds ? [batchIds] : undefined);
        if (mode === 0) {
          const filePath =
            tilePath +
            ".gltf.meshes[" +
            node.mesh +
            "].primitives[" +
            primitiveIndex +
            "]";
          if (
            node.skin !== undefined ||
            sourcePrimitive?.targets !== undefined
          ) {
            throw new TilesetUnsupportedError(
              "glTF POINTS with skins or morph targets",
              filePath,
            );
          }
          inFlight.push(
            pointPrimitive(
              asset,
              meshPrimitive,
              vertexPositions,
              surfaceMaterial,
              sceneTransform,
              worldPosition,
              filePath,
              features,
            ),
          );
          continue;
        }
        const textureInfo =
          surfaceMaterial?.pbrMetallicRoughness?.baseColorTexture;
        const uvSet = textureInfo?.texCoord ?? 0;
        const uvAttribute = `TEXCOORD_${uvSet}`;
        if (!Number.isInteger(uvSet) || uvSet < 0) {
          throw new Error(
            "glTF baseColorTexture.texCoord must be a nonnegative integer",
          );
        }
        const textureCoordinates = accessorFloats(
          meshPrimitive.attributes[uvAttribute],
          "VEC2",
          asset,
          isNormalized(uvAttribute),
        );
        if (textureInfo && !textureCoordinates) {
          throw new Error(`glTF primitive lacks ${uvAttribute}`);
        }
        let indexData = accessorIndices(meshPrimitive.indices, asset);
        if (indexData?.some((index) => index >= numVertices)) {
          throw new Error(
            `glTF primitive index out of bounds for ${numVertices} positions`,
          );
        }
        if (meshPrimitive.mode === 5)
          indexData = triangulateStrip(indexData, numVertices);
        const palette = vertexColors(
          meshPrimitive.attributes.COLOR_0,
          asset,
          numVertices,
        );
        inFlight.push({
          kind: "mesh",
          ...(palette ? { colors: palette } : {}),
          ...(features ? { features } : {}),
          rtc: flattenPrimitiveToRtc(
            {
              positions: vertexPositions,
              ...(normalData ? { normals: normalData } : {}),
              ...(textureCoordinates ? { uvs: textureCoordinates } : {}),
              ...(indexData ? { indices: indexData } : {}),
            },
            sceneTransform,
            worldPosition,
          ),
          ...(meshPrimitive.material !== undefined
            ? { materialIndex: meshPrimitive.material }
            : {}),
        });
      }
    }
    for (const childNode of node.children ?? [])
      await visitNode(childNode, worldPosition);
    ancestors.delete(nodeIndex);
  };
  for (const rootNode of viewer.nodes ?? [])
    await visitNode(rootNode, IDENTITY);
  if (inFlight.length === 0)
    throw new Error("Active glTF scene contains no geometry");
  return inFlight;
};

export const commonOrigin = (
  primitives: readonly PendingPrimitive[],
): [number, number, number] => {
  const lowerBound: [number, number, number] = [Infinity, Infinity, Infinity];
  const upperBound: [number, number, number] = [
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  for (const meshPrimitive of primitives) {
    if (meshPrimitive.kind === "points") continue;
    const rtc = meshPrimitive.kind === "mesh" ? meshPrimitive.rtc : undefined;
    const matrix =
      meshPrimitive.kind === "gaussian"
        ? meshPrimitive.modelToScene
        : undefined;
    const vertexPositions =
      meshPrimitive.kind === "mesh"
        ? meshPrimitive.rtc.positions
        : meshPrimitive.positions;
    for (let cursor = 0; cursor < vertexPositions.length; cursor += 3) {
      for (let dimension = 0; dimension < 3; dimension += 1) {
        const absoluteValue = rtc
          ? rtc.origin[dimension]! + vertexPositions[cursor + dimension]!
          : matrix![dimension]! * vertexPositions[cursor]! +
            matrix![dimension + 4]! * vertexPositions[cursor + 1]! +
            matrix![dimension + 8]! * vertexPositions[cursor + 2]! +
            matrix![dimension + 12]!;
        lowerBound[dimension] = Math.min(lowerBound[dimension]!, absoluteValue);
        upperBound[dimension] = Math.max(upperBound[dimension]!, absoluteValue);
      }
    }
  }
  if (lowerBound[0] === Infinity) return [0, 0, 0];
  return [
    lowerBound[0] + (upperBound[0] - lowerBound[0]) / 2,
    lowerBound[1] + (upperBound[1] - lowerBound[1]) / 2,
    lowerBound[2] + (upperBound[2] - lowerBound[2]) / 2,
  ];
};

export const rebasePositions = (
  relativeCenter: RtcPrimitiveResult,
  baseOrigin: readonly [number, number, number],
): Float32Array => {
  const output = new Float32Array(relativeCenter.positions.length);
  for (let cursor = 0; cursor < output.length; cursor += 3) {
    output[cursor] =
      relativeCenter.origin[0] +
      relativeCenter.positions[cursor]! -
      baseOrigin[0];
    output[cursor + 1] =
      relativeCenter.origin[1] +
      relativeCenter.positions[cursor + 1]! -
      baseOrigin[1];
    output[cursor + 2] =
      relativeCenter.origin[2] +
      relativeCenter.positions[cursor + 2]! -
      baseOrigin[2];
  }
  return output;
};

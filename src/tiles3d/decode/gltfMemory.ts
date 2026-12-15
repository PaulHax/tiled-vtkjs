import { MAX_TILESET_CONTENT_BYTES } from "../tilesetLimits";
import { collectContentBuffers } from "./transfer";
import { GAUSSIAN_EXTENSION } from "./gaussian";
import { estimateSpzMemory, SPZ_EXTENSION } from "./spz";
import type { DecodedPrimitive, DecodedTileContent } from "./types";
import {
  COMPONENTS,
  type GltfJson,
  type GltfPrimitive,
  requireIndex,
} from "./gltfTypes";

const totalByteLength = (bufferList: ReadonlySet<ArrayBuffer>): number => {
  let total = 0;
  for (const storage of bufferList) total += storage.byteLength;
  return total;
};

export const actualBytes = (
  primitives: readonly DecodedPrimitive[],
): DecodedTileContent["byteEstimate"] => {
  const { geometry: shape, textures } = collectContentBuffers(primitives);
  return {
    geometry: totalByteLength(shape),
    textures: totalByteLength(textures),
  };
};

export const checkedGeometryBytes = (byteView: number): number => {
  if (!Number.isSafeInteger(byteView))
    throw new Error("Decoded geometry byte count exceeds safe integer range");
  return byteView;
};

export const estimatePrimitiveMemory = (
  meshPrimitive: GltfPrimitive,
  documentJson: GltfJson,
): { retainedBytes: number; scratchBytes: number } => {
  if (
    meshPrimitive.extensions?.[GAUSSIAN_EXTENSION] !== undefined &&
    typeof meshPrimitive.attributes.POSITION === "number"
  ) {
    const location = requireIndex(
      documentJson.accessors,
      meshPrimitive.attributes.POSITION,
      "Gaussian position accessor",
    );
    const profile = meshPrimitive.extensions[GAUSSIAN_EXTENSION] as {
      extensions?: Record<string, { bufferView?: number }>;
    };
    const encodedData = profile.extensions?.[SPZ_EXTENSION];
    if (encodedData && typeof encodedData.bufferView === "number") {
      const currentView = requireIndex(
        documentJson.bufferViews,
        encodedData.bufferView,
        "compressed SPZ bufferView",
      );
      return estimateSpzMemory(location.count, currentView.byteLength);
    }
    return {
      retainedBytes: location.count * (44 + 16 * 12) * 3 + 128,
      scratchBytes: 0,
    };
  }
  if (meshPrimitive.mode === 0) {
    const location = meshPrimitive.attributes.POSITION;
    const numPoints =
      typeof location === "number"
        ? requireIndex(documentJson.accessors, location, "POINTS POSITION")
            .count
        : 0;
    const drawCount =
      typeof meshPrimitive.indices === "number"
        ? requireIndex(
            documentJson.accessors,
            meshPrimitive.indices,
            "POINTS index",
          ).count
        : numPoints;
    if (
      drawCount * 15 > MAX_TILESET_CONTENT_BYTES ||
      numPoints * 15 > MAX_TILESET_CONTENT_BYTES
    ) {
      throw new Error("glTF POINTS exceed the tile byte limit");
    }
    return {
      retainedBytes: 128 + numPoints * 56 + drawCount * 52,
      scratchBytes: 0,
    };
  }
  // Each instance needs its own decoded attributes, transforms, colors, RTC
  // offsets and triangle indices.
  let byteView = 128;
  for (const referenceValue of Object.values(meshPrimitive.attributes)) {
    if (typeof referenceValue !== "number") continue;
    const attribute = requireIndex(
      documentJson.accessors,
      referenceValue,
      "accessor",
    );
    byteView += attribute.count * (COMPONENTS[attribute.type] ?? 0) * 4 * 4;
  }
  if (typeof meshPrimitive.indices === "number") {
    const attribute = requireIndex(
      documentJson.accessors,
      meshPrimitive.indices,
      "accessor",
    );
    byteView += attribute.count * 4 * 4;
  } else if (
    meshPrimitive.mode === 5 &&
    typeof meshPrimitive.attributes.POSITION === "number"
  ) {
    const attribute = requireIndex(
      documentJson.accessors,
      meshPrimitive.attributes.POSITION,
      "POSITION",
    );
    byteView += attribute.count * 3 * 4;
  }
  return { retainedBytes: byteView, scratchBytes: 0 };
};

/** Account for shared subtrees without expanding every path. */
export const sceneInstanceBytes = (
  documentJson: GltfJson,
  primitiveBytes: (meshPrimitive: GltfPrimitive) => number,
): number => {
  const viewer = requireIndex(
    documentJson.scenes,
    documentJson.scene ?? 0,
    "selected glTF scene",
  );
  const subtreeBytes = new Map<number, number>();
  const bytesByMesh = new Map<number, number>();
  const ancestors = new Set<number>();
  let total = 0;
  for (const rootNode of viewer.nodes ?? []) {
    const stack: { index: number; exiting: boolean }[] = [
      { index: rootNode, exiting: false },
    ];
    while (stack.length) {
      const { index: itemIndex, exiting } = stack.pop()!;
      if (subtreeBytes.has(itemIndex)) continue;
      if (!exiting && ancestors.has(itemIndex))
        throw new Error("Cycle in the glTF node hierarchy");
      const node = requireIndex(documentJson.nodes, itemIndex, "node");
      if (!exiting) {
        ancestors.add(itemIndex);
        stack.push({ index: itemIndex, exiting: true });
        for (const childNode of node.children ?? [])
          stack.push({ index: childNode, exiting: false });
        continue;
      }
      let byteView = 128;
      if (node.mesh !== undefined) {
        let meshBytes = bytesByMesh.get(node.mesh);
        if (meshBytes === undefined) {
          const mesh = requireIndex(documentJson.meshes, node.mesh, "mesh");
          meshBytes = mesh.primitives.reduce(
            (sum, meshPrimitive) =>
              checkedGeometryBytes(sum + primitiveBytes(meshPrimitive)),
            0,
          );
          bytesByMesh.set(node.mesh, meshBytes);
        }
        byteView += meshBytes;
      }
      for (const childNode of node.children ?? [])
        byteView = checkedGeometryBytes(
          byteView + subtreeBytes.get(childNode)!,
        );
      subtreeBytes.set(itemIndex, checkedGeometryBytes(byteView));
      ancestors.delete(itemIndex);
    }
    total = checkedGeometryBytes(total + subtreeBytes.get(rootNode)!);
  }
  return total;
};

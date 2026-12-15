import { LITTLE_ENDIAN } from "../../core/byteOrder";
import type { Mat4 } from "../../core/mat4";
import {
  COMPONENT_BYTES,
  COMPONENTS,
  type ExpandedAccessor,
  type GltfAccessor,
  type GltfNode,
  type ParsedGltf,
  requireIndex,
} from "./gltfTypes";

const readComponent = (
  payload: DataView,
  cursor: number,
  componentType: number,
): number => {
  switch (componentType) {
    case 5120:
      return payload.getInt8(cursor);
    case 5121:
      return payload.getUint8(cursor);
    case 5122:
      return payload.getInt16(cursor, true);
    case 5123:
      return payload.getUint16(cursor, true);
    case 5125:
      return payload.getUint32(cursor, true);
    case 5126:
      return payload.getFloat32(cursor, true);
    default:
      throw new Error(`Unknown glTF component type ${componentType}`);
  }
};

const normalizeComponent = (value: number, componentType: number): number => {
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

const COMPONENT_ARRAYS: Record<
  number,
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor
> = {
  5120: Int8Array,
  5121: Uint8Array,
  5122: Int16Array,
  5123: Uint16Array,
  5125: Uint32Array,
  5126: Float32Array,
};

/**
 * Address component c at e * stride + c. Use DataView for unaligned reads and
 * big-endian hosts.
 */
const alignedComponents = (
  storage: ArrayBuffer,
  begin: number,
  stop: number,
  byteStride: number,
  componentType: number,
):
  | { readonly view: ArrayLike<number>; readonly stride: number }
  | undefined => {
  const ArrayType = COMPONENT_ARRAYS[componentType];
  if (!ArrayType) return undefined;
  const byteView = ArrayType.BYTES_PER_ELEMENT;
  if (byteView > 1 && !LITTLE_ENDIAN) return undefined;
  if (begin % byteView || byteStride % byteView) return undefined;
  return {
    view: new ArrayType(storage, begin, (stop - begin) / byteView),
    stride: byteStride / byteView,
  };
};

const integerType = (value: ArrayBufferView): number | null =>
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

// GLB padding and adjacent views may share storage.
const accessorRange = (
  gltf: ParsedGltf,
  index: number,
  accessor: GltfAccessor,
  elementBytes: number,
) => {
  const view = requireIndex(
    gltf.json.bufferViews,
    accessor.bufferView ?? -1,
    "bufferView",
  );
  const buffer = requireIndex(gltf.buffers, view.buffer, "buffer");
  const viewOffset = view.byteOffset ?? 0;
  const offset = accessor.byteOffset ?? 0;
  const stride = view.byteStride ?? elementBytes;
  const { count } = accessor;
  const length = (count - 1) * stride + elementBytes;
  const start = buffer.byteOffset + viewOffset + offset;
  const end = start + length;
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !Number.isSafeInteger(stride) ||
    stride < elementBytes ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(viewOffset) ||
    viewOffset < 0 ||
    !Number.isSafeInteger(view.byteLength) ||
    offset + length > view.byteLength ||
    viewOffset + view.byteLength > buffer.byteLength ||
    end > buffer.arrayBuffer.byteLength
  ) {
    throw new Error(`glTF accessor ${index} reads past its buffer view`);
  }
  return { buffer, start, end, stride };
};

/** loaders.gl drops normalization when expanding Draco attributes. */
export const accessorFloats = (
  referenceValue: number | ExpandedAccessor | undefined,
  expectedType: "SCALAR" | "VEC2" | "VEC3" | "VEC4",
  asset: ParsedGltf,
  isNormalized = false,
): Float32Array | undefined => {
  if (referenceValue === undefined) return undefined;
  if (typeof referenceValue !== "number") {
    if (!ArrayBuffer.isView(referenceValue.value)) {
      throw new Error("Expanded glTF accessor needs a typed array");
    }
    const items = referenceValue.value as unknown as ArrayLike<number>;
    const componentType = integerType(referenceValue.value);
    return isNormalized && componentType !== null
      ? Float32Array.from(items, (item) =>
          normalizeComponent(item, componentType),
        )
      : Float32Array.from(items);
  }
  const attribute = requireIndex(
    asset.json.accessors,
    referenceValue,
    "accessor",
  );
  if (attribute.type !== expectedType || attribute.sparse) {
    throw new Error(
      `glTF accessor ${referenceValue} must contain dense ${expectedType} data`,
    );
  }
  const components = COMPONENTS[attribute.type];
  const componentBytes = COMPONENT_BYTES[attribute.componentType];
  if (!components || !componentBytes) {
    throw new Error(`Unknown type on glTF accessor ${referenceValue}`);
  }
  const { buffer, start, end, stride } = accessorRange(
    asset,
    referenceValue,
    attribute,
    componentBytes * components,
  );
  const out = new Float32Array(attribute.count * components);
  const typed = alignedComponents(
    buffer.arrayBuffer,
    start,
    end,
    stride,
    attribute.componentType,
  );
  if (typed) {
    const { view: currentView, stride: step } = typed;
    for (let element = 0; element < attribute.count; element += 1) {
      for (let component = 0; component < components; component += 1) {
        const inputValue = currentView[element * step + component]!;
        out[element * components + component] = attribute.normalized
          ? normalizeComponent(inputValue, attribute.componentType)
          : inputValue;
      }
    }
    return out;
  }
  const payload = new DataView(buffer.arrayBuffer);
  for (let element = 0; element < attribute.count; element += 1) {
    for (let component = 0; component < components; component += 1) {
      const value = readComponent(
        payload,
        start + element * stride + component * componentBytes,
        attribute.componentType,
      );
      out[element * components + component] = attribute.normalized
        ? normalizeComponent(value, attribute.componentType)
        : value;
    }
  }
  return out;
};

/**
 * Keep Uint32 output from the decoder. Use the narrowest supported width for
 * other arrays.
 */
export const expandedIndices = (
  inputSource: ArrayBufferView,
): Uint16Array | Uint32Array => {
  if (inputSource instanceof Uint32Array || inputSource instanceof Uint16Array)
    return inputSource.slice();
  if (inputSource instanceof Uint8Array) return new Uint16Array(inputSource);
  if (
    !(
      inputSource instanceof Int8Array ||
      inputSource instanceof Int16Array ||
      inputSource instanceof Int32Array
    )
  ) {
    throw new Error("Expanded glTF indices require an integer array");
  }
  // Spreading large meshes into Math.max can overflow the argument stack.
  let upperLimit = 0;
  for (const value of inputSource) {
    if (value < 0) throw new Error("glTF indices cannot be negative");
    if (value > upperLimit) upperLimit = value;
  }
  return upperLimit <= 65_535
    ? new Uint16Array(inputSource)
    : new Uint32Array(inputSource);
};

export const accessorIndices = (
  referenceValue: number | ExpandedAccessor | undefined,
  asset: ParsedGltf,
): Uint16Array | Uint32Array | undefined => {
  if (referenceValue === undefined) return undefined;
  if (typeof referenceValue !== "number")
    return expandedIndices(referenceValue.value);
  const attribute = requireIndex(
    asset.json.accessors,
    referenceValue,
    "accessor",
  );
  if (
    attribute.type !== "SCALAR" ||
    attribute.sparse ||
    ![5121, 5123, 5125].includes(attribute.componentType)
  ) {
    throw new Error(`Invalid glTF index accessor ${referenceValue}`);
  }
  const { buffer, start, end, stride } = accessorRange(
    asset,
    referenceValue,
    attribute,
    COMPONENT_BYTES[attribute.componentType]!,
  );
  const out =
    attribute.componentType === 5125
      ? new Uint32Array(attribute.count)
      : new Uint16Array(attribute.count);
  const typed = alignedComponents(
    buffer.arrayBuffer,
    start,
    end,
    stride,
    attribute.componentType,
  );
  if (typed) {
    const { view: currentView, stride: step } = typed;
    for (let itemIndex = 0; itemIndex < attribute.count; itemIndex += 1)
      out[itemIndex] = currentView[itemIndex * step]!;
    return out;
  }
  const payload = new DataView(buffer.arrayBuffer);
  for (let itemIndex = 0; itemIndex < attribute.count; itemIndex += 1) {
    out[itemIndex] = readComponent(
      payload,
      start + itemIndex * stride,
      attribute.componentType,
    );
  }
  return out;
};

/** Skip connectors while alternating strip winding. */
export const triangulateStrip = (
  indexData: Uint16Array | Uint32Array | undefined,
  numVertices: number,
): Uint16Array | Uint32Array => {
  const count = indexData?.length ?? numVertices;
  const at = (itemIndex: number): number => indexData?.[itemIndex] ?? itemIndex;
  let triangleCount = 0;
  for (let i = 2; i < count; i += 1) {
    const first = at(i - 2),
      second = at(i - 1),
      third = at(i);
    if (first !== second && second !== third && first !== third)
      triangleCount += 1;
  }
  const outputData =
    numVertices <= 65_536
      ? new Uint16Array(triangleCount * 3)
      : new Uint32Array(triangleCount * 3);
  let cursor = 0;
  for (let i = 2; i < count; i += 1) {
    const first = at(i - 2),
      second = at(i - 1),
      third = at(i);
    if (first === second || second === third || first === third) continue;
    outputData[cursor++] = i % 2 === 0 ? first : second;
    outputData[cursor++] = i % 2 === 0 ? second : first;
    outputData[cursor++] = third;
  }
  return outputData;
};

export const nodeMatrix = (node: GltfNode): Mat4 => {
  if (node.matrix) {
    if (node.matrix.length !== 16 || !node.matrix.every(Number.isFinite)) {
      throw new Error("glTF node matrices need 16 finite values");
    }
    return [...node.matrix] as Mat4;
  }
  const offsetVector = node.translation ?? [0, 0, 0];
  const scaleFactor = node.scale ?? [1, 1, 1];
  const rotation = node.rotation ?? [0, 0, 0, 1];
  if (
    offsetVector.length !== 3 ||
    scaleFactor.length !== 3 ||
    rotation.length !== 4 ||
    [...offsetVector, ...scaleFactor, ...rotation].some(
      (item) => !Number.isFinite(item),
    )
  ) {
    throw new Error("Check glTF transform dimensions and finite values");
  }
  const spanLength = Math.hypot(...rotation);
  if (spanLength <= 1e-12)
    throw new Error("glTF rotation has near-zero length");
  const [tileX, tileY, tileZ, w] = rotation.map(
    (item) => item / spanLength,
  ) as [number, number, number, number];
  const sx = scaleFactor[0]!;
  const sy = scaleFactor[1]!;
  const sz = scaleFactor[2]!;
  return [
    (1 - 2 * (tileY * tileY + tileZ * tileZ)) * sx,
    2 * (tileX * tileY + tileZ * w) * sx,
    2 * (tileX * tileZ - tileY * w) * sx,
    0,
    2 * (tileX * tileY - tileZ * w) * sy,
    (1 - 2 * (tileX * tileX + tileZ * tileZ)) * sy,
    2 * (tileY * tileZ + tileX * w) * sy,
    0,
    2 * (tileX * tileZ + tileY * w) * sz,
    2 * (tileY * tileZ - tileX * w) * sz,
    (1 - 2 * (tileX * tileX + tileY * tileY)) * sz,
    0,
    offsetVector[0]!,
    offsetVector[1]!,
    offsetVector[2]!,
    1,
  ];
};

export const vertexColors = (
  referenceValue: number | ExpandedAccessor | undefined,
  asset: ParsedGltf,
  numVertices: number,
): Float32Array | undefined => {
  if (referenceValue === undefined) return undefined;
  const attribute =
    typeof referenceValue === "number"
      ? requireIndex(asset.json.accessors, referenceValue, "color accessor")
      : referenceValue;
  if (attribute.type !== "VEC3" && attribute.type !== "VEC4") {
    throw new Error("glTF COLOR_0 must use VEC3 or VEC4");
  }
  // glTF encodes integer colors as normalized components.
  const items = accessorFloats(referenceValue, attribute.type, asset, true)!;
  const components = attribute.type === "VEC3" ? 3 : 4;
  if (
    items.length !== numVertices * components ||
    items.some((item) => !Number.isFinite(item) || item < 0 || item > 1)
  ) {
    throw new Error("Every POSITION needs a normalized COLOR_0");
  }
  if (components === 4) return items;
  const palette = new Float32Array(numVertices * 4).fill(1);
  for (let currentVertex = 0; currentVertex < numVertices; currentVertex += 1) {
    palette.set(
      items.subarray(
        currentVertex * components,
        (currentVertex + 1) * components,
      ),
      currentVertex * 4,
    );
  }
  return palette;
};

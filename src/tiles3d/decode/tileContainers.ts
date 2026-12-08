import type { Vec3 } from "../../core/geometry";
import {
  batchedTableOffsets,
  binaryTileType,
  glbHeader,
} from "../inspectionContent";
import { MAX_TILESET_DOCUMENT_BYTES } from "../tilesetLimits";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";

export type TileByteSpan = {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly path: string;
};

type BatchedTile = {
  readonly glb: TileByteSpan;
  readonly rtcCenter?: Vec3;
  readonly batchLength: number;
  readonly batchTable?: {
    readonly json: Readonly<Record<string, unknown>>;
    readonly binary: Uint8Array<ArrayBuffer>;
  };
};

const COMMON_HEADER_BYTES = 12;
const COMPOSITE_HEADER_BYTES = 16;
const MAX_COMPOSITE_DEPTH = 16;
const MAX_COMPOSITE_MEMBERS = 4_096;

const dataView = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const tableObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const containerHeader = (
  { bytes, path }: TileByteSpan,
  kind: "b3dm" | "cmpt",
): DataView => {
  if (bytes.byteLength < COMMON_HEADER_BYTES || binaryTileType(bytes) !== kind)
    throw new TilesetValidationError(path, "invalid " + kind + " header");
  const view = dataView(bytes);
  if (view.getUint32(4, true) !== 1)
    throw new TilesetUnsupportedError(kind + " version other than 1", path);
  if (view.getUint32(8, true) !== bytes.byteLength)
    throw new TilesetValidationError(
      path,
      "invalid " + kind + " declared length",
    );
  return view;
};

const boundedTable = <T extends ArrayBuffer>(
  bytes: Uint8Array<T>,
  path: string,
): Record<string, unknown> => {
  if (bytes.byteLength > MAX_TILESET_DOCUMENT_BYTES)
    throw new TilesetValidationError(path, "table JSON exceeds the byte limit");
  try {
    const document: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (tableObject(document)) return document;
  } catch {
    throw new TilesetValidationError(path, "invalid table JSON");
  }
  throw new TilesetValidationError(path, "expected a table JSON object");
};

const propertyOffset = (
  raw: unknown,
  bytes: Uint8Array,
  size: number,
  path: string,
): number => {
  const offset = tableObject(raw) ? raw.byteOffset : undefined;
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset % 4 !== 0 ||
    offset > bytes.byteLength - size
  ) {
    throw new TilesetValidationError(
      path,
      "invalid feature table binary offset",
    );
  }
  return offset;
};

const batchCount = (
  value: unknown,
  binary: Uint8Array,
  path: string,
): number => {
  if (tableObject(value))
    return dataView(binary).getUint32(
      propertyOffset(value, binary, 4, path),
      true,
    );
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 0xffffffff
  ) {
    throw new TilesetValidationError(path, "expected an unsigned batch count");
  }
  return value;
};

const featureCenter = (
  value: unknown,
  binary: Uint8Array,
  path: string,
): Vec3 | undefined => {
  if (value === undefined) return undefined;
  const view = dataView(binary);
  const center: unknown = tableObject(value)
    ? (() => {
        const offset = propertyOffset(value, binary, 12, path);
        return [
          view.getFloat32(offset, true),
          view.getFloat32(offset + 4, true),
          view.getFloat32(offset + 8, true),
        ];
      })()
    : value;
  if (
    !Array.isArray(center) ||
    center.length !== 3 ||
    center.some((component) => !Number.isFinite(component))
  ) {
    throw new TilesetValidationError(path, "expected three finite coordinates");
  }
  return [center[0], center[1], center[2]] as Vec3;
};

const componentWidths = new Map([
  ["BYTE", 1],
  ["UNSIGNED_BYTE", 1],
  ["SHORT", 2],
  ["UNSIGNED_SHORT", 2],
  ["INT", 4],
  ["UNSIGNED_INT", 4],
  ["FLOAT", 4],
  ["DOUBLE", 8],
]);
const typeComponents = new Map([
  ["SCALAR", 1],
  ["VEC2", 2],
  ["VEC3", 3],
  ["VEC4", 4],
]);

const validateBatchProperties = (
  json: Record<string, unknown>,
  binary: Uint8Array,
  batchLength: number,
  path: string,
): void => {
  for (const [name, property] of Object.entries(json)) {
    if (name === "extensions" || name === "extras") continue;
    if (Array.isArray(property)) {
      if (property.length !== batchLength)
        throw new TilesetValidationError(
          path,
          "batch table array length differs from BATCH_LENGTH",
        );
      continue;
    }
    if (!tableObject(property))
      throw new TilesetValidationError(
        path,
        "expected a batch table array or binary property",
      );
    const width =
      typeof property.componentType === "string"
        ? componentWidths.get(property.componentType)
        : undefined;
    const components =
      typeof property.type === "string"
        ? typeComponents.get(property.type)
        : undefined;
    const offset = property.byteOffset;
    if (
      width === undefined ||
      components === undefined ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % width !== 0 ||
      batchLength * width * components > binary.byteLength - offset
    ) {
      throw new TilesetValidationError(
        path,
        "batch table binary property exceeds its bounded span or has an invalid format",
      );
    }
  }
};

const detectEmbeddedGlb = (bytes: Uint8Array, offset: number): boolean => {
  if (offset + COMMON_HEADER_BYTES > bytes.byteLength) return false;
  const glb = bytes.subarray(offset);
  if (binaryTileType(glb) !== "glb") return false;
  const view = dataView(glb);
  const size = view.getUint32(8, true);
  const version = view.getUint32(4, true);
  return (
    (version === 1 || version === 2) &&
    size >= 20 &&
    size <= glb.byteLength &&
    glb.byteLength - size < 8
  );
};

export const readBatchedTile = (tile: TileByteSpan): BatchedTile => {
  const { bytes, path } = tile;
  const view = containerHeader(tile, "b3dm");
  const offsets = batchedTableOffsets(bytes);
  const glbOffset = offsets?.[4];
  if (
    !offsets ||
    glbOffset === undefined ||
    !detectEmbeddedGlb(bytes, glbOffset)
  ) {
    // Old layouts name the complete batch table at offset 16 or its JSON
    // and binary lengths at 12/16. Check their possible GLB spans directly.
    if (
      bytes.byteLength >= 20 &&
      detectEmbeddedGlb(bytes, 20 + view.getUint32(16, true))
    ) {
      throw new TilesetUnsupportedError("b3dm 20-byte legacy header", path);
    }
    if (
      bytes.byteLength >= 24 &&
      detectEmbeddedGlb(
        bytes,
        24 + view.getUint32(12, true) + view.getUint32(16, true),
      )
    ) {
      throw new TilesetUnsupportedError("b3dm 24-byte legacy header", path);
    }
    throw new TilesetValidationError(
      path,
      "invalid b3dm header, table lengths, or embedded GLB",
    );
  }
  if (
    bytes.byteLength % 4 !== 0 ||
    offsets.slice(1).some((offset) => offset % 4 !== 0)
  )
    throw new TilesetValidationError(
      path,
      "unaligned b3dm table or embedded GLB",
    );
  const [featureStart, featureEnd, batchStart, batchEnd, binaryEnd] = offsets;
  const feature = boundedTable(
    bytes.subarray(featureStart, featureEnd),
    path + ".featureTable",
  );
  const featureBinary = bytes.subarray(featureEnd, batchStart);
  const batchLength = batchCount(
    feature.BATCH_LENGTH,
    featureBinary,
    path + ".featureTable.BATCH_LENGTH",
  );
  const rtcCenter = featureCenter(
    feature.RTC_CENTER,
    featureBinary,
    path + ".featureTable.RTC_CENTER",
  );

  let batchTable: BatchedTile["batchTable"];
  if (batchEnd > batchStart) {
    const json = boundedTable(
      bytes.subarray(batchStart, batchEnd),
      path + ".batchTable",
    );
    const binary = bytes.subarray(batchEnd, binaryEnd);
    validateBatchProperties(json, binary, batchLength, path + ".batchTable");
    batchTable = { json, binary };
  } else if (binaryEnd > batchEnd) {
    throw new TilesetValidationError(
      path + ".batchTable",
      "batch table binary has no JSON descriptors",
    );
  }

  const embedded = bytes.subarray(glbOffset);
  const length = dataView(embedded).getUint32(8, true);
  const glb = embedded.subarray(0, length);
  if (embedded.subarray(length).some((byte) => byte !== 0 && byte !== 0x20))
    throw new TilesetValidationError(path, "invalid b3dm GLB padding");
  const header = glbHeader(glb, path, glb.byteLength);
  if (header?.version === 1)
    throw new TilesetUnsupportedError("b3dm embedded GLB version 1", path);
  if (!header || header.version !== 2)
    throw new TilesetValidationError(path, "invalid b3dm embedded GLB header");

  return {
    glb: { bytes: glb, path },
    batchLength,
    ...(rtcCenter ? { rtcCenter } : {}),
    ...(batchTable ? { batchTable } : {}),
  };
};

export function* compositeLeaves(
  tile: TileByteSpan,
): IterableIterator<TileByteSpan> {
  let remainingMembers = MAX_COMPOSITE_MEMBERS;
  function* visit(
    inner: TileByteSpan,
    depth: number,
  ): IterableIterator<TileByteSpan> {
    if (depth > MAX_COMPOSITE_DEPTH) {
      throw new TilesetValidationError(
        inner.path,
        "composite nesting exceeds the depth limit",
      );
    }
    const { bytes, path } = inner;
    const view = containerHeader(inner, "cmpt");
    if (bytes.byteLength < COMPOSITE_HEADER_BYTES)
      throw new TilesetValidationError(path, "truncated cmpt header");
    const count = view.getUint32(12, true);
    if (
      count === 0 ||
      count > remainingMembers ||
      count >
        Math.floor(
          (bytes.byteLength - COMPOSITE_HEADER_BYTES) / COMMON_HEADER_BYTES,
        )
    ) {
      throw new TilesetValidationError(path, "invalid composite child count");
    }
    remainingMembers -= count;
    let offset = COMPOSITE_HEADER_BYTES;
    for (let index = 0; index < count; index += 1) {
      const childPath = path + ".contents[" + index + "]";
      if (offset + COMMON_HEADER_BYTES > bytes.byteLength)
        throw new TilesetValidationError(
          childPath,
          "truncated composite child header",
        );
      const length = view.getUint32(offset + 8, true);
      if (
        length < COMMON_HEADER_BYTES ||
        length > bytes.byteLength - offset ||
        length % 8 !== 0
      ) {
        throw new TilesetValidationError(
          childPath,
          "invalid composite child length",
        );
      }
      const child = {
        bytes: bytes.subarray(offset, offset + length),
        path: childPath,
      };
      if (binaryTileType(child.bytes) === "cmpt")
        yield* visit(child, depth + 1);
      else yield child;
      offset += length;
    }
    if (offset !== bytes.byteLength)
      throw new TilesetValidationError(
        path,
        "composite child lengths do not consume the enclosing tile",
      );
  }
  yield* visit(tile, 0);
}

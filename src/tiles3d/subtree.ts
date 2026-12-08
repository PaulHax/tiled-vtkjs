/** Reader for JSON and binary 3D Tiles 1.1 subtrees. */

import {
  branchFactor,
  maxSubtreeLevels,
  subtreeLevelOffset,
  type ImplicitSubdivisionScheme,
} from "./implicitCoordinates";
import {
  integerAtLeast,
  boxAxesAreIndependent,
  TilesetValidationError,
  type TilesetBox,
} from "./tilesetSource";

export type SubtreeAvailability = {
  readonly length: number;
  readonly availableCount: number;
  readonly bits: boolean | Uint8Array<ArrayBuffer>;
};

import { MAX_TILESET_DOCUMENT_BYTES } from "./tilesetLimits";

export const MAX_SUBTREE_BYTES = 32 * 1024 * 1024;

export type SubtreeOptions = {
  readonly scheme: ImplicitSubdivisionScheme;
  readonly levels: number;
  readonly contentCount: number;
  readonly schema?: unknown;
};

type MetadataBounds = {
  readonly rows: Float64Array<ArrayBuffer>;
  /** Omitted when every tile is available. */
  readonly indexes?: Float64Array<ArrayBuffer>;
};

export type ParsedSubtree = {
  readonly byteLength: number;
  readonly tileAvailability: SubtreeAvailability;
  readonly contentAvailability: readonly SubtreeAvailability[];
  readonly childSubtreeAvailability: SubtreeAvailability;
  readonly metadataBounds?: MetadataBounds;
};

const objectAt = (value: unknown, path: string): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TilesetValidationError(path, "expected an object");
  }
  return value as Record<string, unknown>;
};

const arrayAt = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw new TilesetValidationError(path, "expected an array");
  }
  return value;
};

const uint64 = (view: DataView, offset: number, path: string): number => {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new TilesetValidationError(
      path,
      "value exceeds the safe integer range",
    );
  }
  return Number(value);
};

const boxFrom = (values: readonly number[], path: string): TilesetBox => {
  if (values.length !== 12 || values.some((value) => !Number.isFinite(value))) {
    throw new TilesetValidationError(
      path,
      "expected exactly 12 finite numbers",
    );
  }
  const halfAxes = values.slice(3);
  if (!boxAxesAreIndependent(halfAxes)) {
    throw new TilesetValidationError(
      path,
      "nonzero box half axes must be linearly independent",
    );
  }
  return Object.freeze({
    center: Object.freeze(values.slice(0, 3)) as TilesetBox["center"],
    halfAxes: Object.freeze(halfAxes) as TilesetBox["halfAxes"],
  });
};

const popcount = Uint8Array.from(
  { length: 256 },
  (_, value) => value.toString(2).replaceAll("0", "").length,
);

const countAvailable = (bytes: Uint8Array): number => {
  let count = 0;
  for (const byte of bytes) count += popcount[byte]!;
  return count;
};

export const subtreeAvailable = (
  { length, bits }: SubtreeAvailability,
  index: number,
): boolean => {
  if (!Number.isSafeInteger(index) || index < 0 || index >= length)
    return false;
  return typeof bits === "boolean"
    ? bits
    : ((bits[Math.floor(index / 8)]! >> (index % 8)) & 1) === 1;
};

const availabilityAt = (
  rawValue: unknown,
  path: string,
  expectedBits: number,
  views: readonly Uint8Array<ArrayBuffer>[],
  reserveBitstream: (bytes: number, path: string) => void,
): SubtreeAvailability => {
  const raw = objectAt(rawValue, path);
  const hasConstant = raw.constant !== undefined;
  const hasBitstream = raw.bitstream !== undefined;
  if (hasConstant === hasBitstream) {
    throw new TilesetValidationError(
      path,
      "expected exactly one of constant or bitstream",
    );
  }
  if (hasConstant) {
    if (raw.constant !== 0 && raw.constant !== 1) {
      throw new TilesetValidationError(`${path}.constant`, "expected 0 or 1");
    }
    const count = raw.constant === 1 ? expectedBits : 0;
    if (raw.availableCount !== undefined && raw.availableCount !== count) {
      throw new TilesetValidationError(
        `${path}.availableCount`,
        `expected ${count}`,
      );
    }
    return {
      length: expectedBits,
      availableCount: count,
      bits: raw.constant === 1,
    };
  }

  const viewIndex = integerAtLeast(raw.bitstream, 0, `${path}.bitstream`);
  const bufferView = views[viewIndex];
  if (!bufferView) {
    throw new TilesetValidationError(
      `${path}.bitstream`,
      `buffer view ${viewIndex} is missing`,
    );
  }
  const requiredBytes = Math.ceil(expectedBits / 8);
  if (bufferView.length < requiredBytes) {
    throw new TilesetValidationError(
      `${path}.bitstream`,
      `buffer view is shorter than ${requiredBytes} bytes`,
    );
  }
  reserveBitstream(requiredBytes, `${path}.bitstream`);
  const bytes = bufferView.subarray(0, requiredBytes);
  const tail = expectedBits % 8;
  if (tail && bytes[requiredBytes - 1]! >= 2 ** tail)
    throw new TilesetValidationError(
      `${path}.bitstream`,
      "trailing bits must be zero",
    );
  const count = countAvailable(bytes);
  if (raw.availableCount !== undefined) {
    const declared = integerAtLeast(
      raw.availableCount,
      0,
      `${path}.availableCount`,
    );
    if (declared !== count) {
      throw new TilesetValidationError(
        `${path}.availableCount`,
        `declares ${declared}, but the bitstream contains ${count}`,
      );
    }
  }
  return { length: expectedBits, availableCount: count, bits: bytes };
};

const parseMetadataBounds = (
  raw: Record<string, unknown>,
  schemaValue: unknown,
  views: readonly Uint8Array<ArrayBuffer>[],
  availability: SubtreeAvailability,
): MetadataBounds | undefined => {
  if (raw.tileMetadata === undefined) return undefined;
  const schema = objectAt(schemaValue, "schema");
  const classes = objectAt(schema.classes, "schema.classes");
  const tables = arrayAt(raw.propertyTables, "subtree.propertyTables");
  const tableIndex = integerAtLeast(
    raw.tileMetadata,
    0,
    "subtree.tileMetadata",
  );
  const table = objectAt(
    tables[tableIndex],
    `subtree.propertyTables[${tableIndex}]`,
  );
  if (typeof table.class !== "string" || table.class.length === 0) {
    throw new TilesetValidationError(
      `subtree.propertyTables[${tableIndex}].class`,
      "expected a non-empty string",
    );
  }
  const metadataClass = objectAt(
    classes[table.class],
    `schema.classes.${table.class}`,
  );
  const classProperties = objectAt(
    metadataClass.properties ?? {},
    `schema.classes.${table.class}.properties`,
  );
  const semanticProperties = Object.entries(classProperties).filter(
    ([, value]) => {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        return false;
      return (
        (value as Record<string, unknown>).semantic === "TILE_BOUNDING_BOX"
      );
    },
  );
  if (semanticProperties.length === 0) return undefined;
  if (semanticProperties.length !== 1) {
    throw new TilesetValidationError(
      `schema.classes.${table.class}.properties`,
      "expected exactly one TILE_BOUNDING_BOX semantic",
    );
  }
  const [propertyName, propertyValue] = semanticProperties[0]!;
  const classProperty = objectAt(
    propertyValue,
    `schema.classes.${table.class}.properties.${propertyName}`,
  );
  if (
    classProperty.type !== "SCALAR" ||
    (classProperty.componentType !== "FLOAT32" &&
      classProperty.componentType !== "FLOAT64") ||
    classProperty.array !== true ||
    classProperty.count !== 12 ||
    classProperty.required !== true
  ) {
    throw new TilesetValidationError(
      `schema.classes.${table.class}.properties.${propertyName}`,
      "TILE_BOUNDING_BOX must be a required fixed array of 12 FLOAT32 or FLOAT64 scalars",
    );
  }
  const rowCount = integerAtLeast(
    table.count,
    0,
    `subtree.propertyTables[${tableIndex}].count`,
  );
  if (rowCount !== availability.availableCount) {
    throw new TilesetValidationError(
      `subtree.propertyTables[${tableIndex}].count`,
      `expected ${availability.availableCount} available-tile rows`,
    );
  }
  const tableProperties = objectAt(
    table.properties,
    `subtree.propertyTables[${tableIndex}].properties`,
  );
  const property = objectAt(
    tableProperties[propertyName],
    `subtree.propertyTables[${tableIndex}].properties.${propertyName}`,
  );
  const valuesViewIndex = integerAtLeast(
    property.values,
    0,
    `subtree.propertyTables[${tableIndex}].properties.${propertyName}.values`,
  );
  const valuesView = views[valuesViewIndex];
  if (!valuesView) {
    throw new TilesetValidationError(
      `subtree.propertyTables[${tableIndex}].properties.${propertyName}.values`,
      `buffer view ${valuesViewIndex} is missing`,
    );
  }
  const bytesPerComponent = classProperty.componentType === "FLOAT64" ? 8 : 4;
  const requiredBytes = rowCount * 12 * bytesPerComponent;
  if (valuesView.length !== requiredBytes) {
    throw new TilesetValidationError(
      `subtree.bufferViews[${valuesViewIndex}].byteLength`,
      `expected exactly ${requiredBytes} bytes`,
    );
  }
  if (valuesView.byteOffset % bytesPerComponent !== 0) {
    throw new TilesetValidationError(
      `subtree.bufferViews[${valuesViewIndex}].byteOffset`,
      `expected ${bytesPerComponent}-byte alignment`,
    );
  }
  const values = new DataView(
    valuesView.buffer,
    valuesView.byteOffset,
    valuesView.byteLength,
  );
  const rows = new Float64Array(rowCount * 12);
  const indexes =
    availability.bits === true ? undefined : new Float64Array(rowCount);

  const readRow = (row: number, tileIndex: number): void => {
    if (indexes) indexes[row] = tileIndex;
    const start = row * 12;
    for (let component = 0; component < 12; component++) {
      const offset = (start + component) * bytesPerComponent;
      rows[start + component] =
        bytesPerComponent === 8
          ? values.getFloat64(offset, true)
          : values.getFloat32(offset, true);
    }
    boxFrom(
      Array.from(rows.subarray(start, start + 12)),
      `subtree.tileMetadata[${row}].${propertyName}`,
    );
  };

  if (typeof availability.bits === "boolean") {
    for (let row = 0; row < rowCount; row++) readRow(row, row);
  } else {
    let row = 0;
    for (let index = 0; index < availability.bits.length; index++) {
      const byte = availability.bits[index]!;
      if (!byte) continue;
      for (let bit = 0; bit < 8; bit++) {
        const tileIndex = index * 8 + bit;
        if (tileIndex < availability.length && byte & (1 << bit))
          readRow(row++, tileIndex);
      }
    }
  }
  return { rows, ...(indexes ? { indexes } : {}) };
};

export const subtreeMetadataBox = (
  subtree: ParsedSubtree,
  tileIndex: number,
): TilesetBox | undefined => {
  const metadata = subtree.metadataBounds;
  if (!metadata) return undefined;
  const { indexes, rows } = metadata;
  let row = tileIndex;
  if (indexes) {
    let lower = 0;
    let upper = indexes.length;
    while (lower < upper) {
      const mid = Math.floor((lower + upper) / 2);
      if (indexes[mid]! < tileIndex) lower = mid + 1;
      else upper = mid;
    }
    if (indexes[lower] !== tileIndex) return undefined;
    row = lower;
  }
  const start = row * 12;
  if (start < 0 || start + 12 > rows.length) return undefined;
  return {
    center: [rows[start]!, rows[start + 1]!, rows[start + 2]!],
    halfAxes: Array.from(
      rows.subarray(start + 3, start + 12),
    ) as unknown as TilesetBox["halfAxes"],
  };
};

type BufferDeclaration =
  | {
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly uri?: undefined;
      readonly length: number;
    }
  | { readonly uri: string; readonly length: number };

type SubtreeInput = {
  readonly raw: Record<string, unknown>;
  readonly buffers: readonly BufferDeclaration[];
  readonly byteLength: number;
};

const subtreeInput = (content: ArrayBuffer): SubtreeInput => {
  if (content.byteLength > MAX_SUBTREE_BYTES)
    throw new TilesetValidationError(
      "subtree",
      `subtree exceeds ${MAX_SUBTREE_BYTES} bytes`,
    );
  const header = new DataView(content);
  const binaryFormat =
    content.byteLength >= 4 && header.getUint32(0) === 0x73756274;
  let json = new Uint8Array(content);
  let binary: Uint8Array<ArrayBuffer> | undefined;
  if (binaryFormat) {
    if (content.byteLength < 24)
      throw new TilesetValidationError("subtree", "binary header is truncated");
    if (header.getUint32(4, true) !== 1)
      throw new TilesetValidationError("subtree.version", "expected 1");
    const jsonLength = uint64(header, 8, "subtree.jsonByteLength");
    const binaryLength = uint64(header, 16, "subtree.binaryByteLength");
    if (jsonLength % 8 !== 0 || binaryLength % 8 !== 0)
      throw new TilesetValidationError(
        "subtree",
        "JSON and binary chunks must be 8-byte aligned",
      );
    if (
      jsonLength > content.byteLength - 24 ||
      binaryLength !== content.byteLength - 24 - jsonLength
    )
      throw new TilesetValidationError(
        "subtree",
        "header chunk lengths do not match the payload length",
      );
    json = new Uint8Array(content, 24, jsonLength);
    let end = json.length;
    while (end > 0 && (json[end - 1] === 0 || json[end - 1] === 0x20)) end--;
    json = json.subarray(0, end);
    binary = new Uint8Array(content, 24 + jsonLength, binaryLength);
  }
  if (json.byteLength > MAX_TILESET_DOCUMENT_BYTES)
    throw new TilesetValidationError(
      "subtree.json",
      `JSON chunk exceeds ${MAX_TILESET_DOCUMENT_BYTES} bytes`,
    );
  let document: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(json);
    document = JSON.parse(text);
  } catch {
    throw new TilesetValidationError("subtree.json", "invalid UTF-8 JSON");
  }
  const raw = objectAt(document, "subtree");
  if (raw.schema !== undefined || raw.schemaUri !== undefined)
    throw new TilesetValidationError(
      "subtree.schema",
      "schema must be declared by the tileset",
    );
  const declarations = arrayAt(raw.buffers ?? [], "subtree.buffers");
  if (declarations.length > 64)
    throw new TilesetValidationError(
      "subtree.buffers",
      "expected at most 64 buffers",
    );
  let byteLength = content.byteLength;
  const buffers = declarations.map((entry, index): BufferDeclaration => {
    const path = `subtree.buffers[${index}]`;
    const buffer = objectAt(entry, path);
    const length = integerAtLeast(buffer.byteLength, 0, `${path}.byteLength`);
    if (buffer.uri === undefined) {
      if (!binary || index !== 0)
        throw new TilesetValidationError(
          `${path}.uri`,
          "expected an external URI",
        );
      if (length > binary.length || binary.length - length > 7)
        throw new TilesetValidationError(
          `${path}.byteLength`,
          "length does not match the binary chunk",
        );
      return { bytes: binary.subarray(0, length), length };
    }
    if (typeof buffer.uri !== "string" || buffer.uri.trim().length === 0)
      throw new TilesetValidationError(
        `${path}.uri`,
        "expected a non-empty string",
      );
    byteLength += length;
    if (byteLength > MAX_SUBTREE_BYTES)
      throw new TilesetValidationError(
        `${path}.byteLength`,
        `combined subtree exceeds ${MAX_SUBTREE_BYTES} bytes`,
      );
    return { uri: buffer.uri, length };
  });
  return { raw, buffers, byteLength };
};

const contentFitsTileAvailability = (
  content: SubtreeAvailability,
  tiles: SubtreeAvailability,
): boolean => {
  if (content.availableCount === 0 || tiles.availableCount === tiles.length)
    return true;
  const contentBits = content.bits;
  const tileBits = tiles.bits;
  if (typeof contentBits === "boolean" || typeof tileBits === "boolean")
    return false;
  return contentBits.every((byte, index) => (byte & ~tileBits[index]!) === 0);
};

const parseInput = (
  { raw, byteLength }: SubtreeInput,
  options: SubtreeOptions,
  buffers: readonly Uint8Array<ArrayBuffer>[],
): ParsedSubtree => {
  const { scheme, levels, contentCount, schema } = options;
  if (
    !Number.isSafeInteger(levels) ||
    levels < 1 ||
    levels > maxSubtreeLevels(scheme)
  )
    throw new TilesetValidationError(
      "subtree",
      "subtree levels exceed the exact availability range",
    );
  const tileCount = subtreeLevelOffset(scheme, levels);
  const viewRecords = arrayAt(raw.bufferViews ?? [], "subtree.bufferViews");
  if (viewRecords.length > 4096)
    throw new TilesetValidationError(
      "subtree.bufferViews",
      "expected at most 4096 buffer views",
    );
  const views = viewRecords.map((entry, index) => {
    const path = `subtree.bufferViews[${index}]`;
    const view = objectAt(entry, path);
    const buffer = buffers[integerAtLeast(view.buffer, 0, `${path}.buffer`)];
    if (!buffer)
      throw new TilesetValidationError(`${path}.buffer`, "buffer is missing");
    const offset = integerAtLeast(
      view.byteOffset ?? 0,
      0,
      `${path}.byteOffset`,
    );
    const length = integerAtLeast(view.byteLength, 1, `${path}.byteLength`);
    if (offset % 8 !== 0)
      throw new TilesetValidationError(
        `${path}.byteOffset`,
        "expected 8-byte alignment",
      );
    if (offset > buffer.length || length > buffer.length - offset)
      throw new TilesetValidationError(
        path,
        "range exceeds the declared buffer length",
      );
    return buffer.subarray(offset, offset + length);
  });

  let workBytes = 0;
  const reserveBitstream = (bytes: number, path: string) => {
    workBytes += bytes;
    if (workBytes > MAX_SUBTREE_BYTES)
      throw new TilesetValidationError(
        path,
        `combined availability exceeds ${MAX_SUBTREE_BYTES} bytes`,
      );
  };
  const tileAvailability = availabilityAt(
    raw.tileAvailability,
    "subtree.tileAvailability",
    tileCount,
    views,
    reserveBitstream,
  );
  if (!subtreeAvailable(tileAvailability, 0))
    throw new TilesetValidationError(
      "subtree.tileAvailability",
      "the subtree root tile must be available",
    );
  const contentAvailabilityValues =
    raw.contentAvailability === undefined
      ? []
      : arrayAt(raw.contentAvailability, "subtree.contentAvailability");
  if (contentAvailabilityValues.length !== contentCount)
    throw new TilesetValidationError(
      "subtree.contentAvailability",
      `expected ${contentCount} streams`,
    );
  const contentAvailability = contentAvailabilityValues.map((value, index) => {
    const path = `subtree.contentAvailability[${index}]`;
    const availability = availabilityAt(
      value,
      path,
      tileCount,
      views,
      reserveBitstream,
    );
    if (!contentFitsTileAvailability(availability, tileAvailability))
      throw new TilesetValidationError(
        path,
        "content is available for an unavailable tile",
      );
    return availability;
  });
  const childSubtreeAvailability = availabilityAt(
    raw.childSubtreeAvailability,
    "subtree.childSubtreeAvailability",
    branchFactor(scheme) ** levels,
    views,
    reserveBitstream,
  );
  const metadataBounds = parseMetadataBounds(
    raw,
    schema,
    views,
    tileAvailability,
  );
  return {
    byteLength:
      byteLength +
      (metadataBounds?.rows.byteLength ?? 0) +
      (metadataBounds?.indexes?.byteLength ?? 0),
    tileAvailability,
    contentAvailability,
    childSubtreeAvailability,
    ...(metadataBounds ? { metadataBounds } : {}),
  };
};

export const parseSubtree = (
  content: ArrayBuffer,
  options: SubtreeOptions,
): ParsedSubtree => {
  const input = subtreeInput(content);
  return parseInput(
    input,
    options,
    input.buffers.map((buffer, index) => {
      if (buffer.uri === undefined) return buffer.bytes;
      throw new TilesetValidationError(
        `subtree.buffers[${index}].uri`,
        "external buffer has not been loaded",
      );
    }),
  );
};

export const loadSubtree = async (
  content: ArrayBuffer,
  options: SubtreeOptions,
  read: (uri: string, length: number, path: string) => Promise<ArrayBuffer>,
  reserveMemory?: (bytes: number) => Promise<void>,
): Promise<ParsedSubtree> => {
  const input = subtreeInput(content);
  const externalBytes = input.byteLength - content.byteLength;
  if (externalBytes) await reserveMemory?.(externalBytes * 2);
  const buffers: Uint8Array<ArrayBuffer>[] = [];
  for (const [index, buffer] of input.buffers.entries()) {
    if (buffer.uri === undefined) {
      buffers.push(buffer.bytes);
      continue;
    }
    const path = `subtree.buffers[${index}]`;
    const bytes = await read(buffer.uri, buffer.length, `${path}.uri`);
    if (bytes.byteLength !== buffer.length)
      throw new TilesetValidationError(
        `${path}.byteLength`,
        "length does not match the external buffer",
      );
    buffers.push(new Uint8Array(bytes));
  }
  if (input.raw.tileMetadata !== undefined)
    await reserveMemory?.(input.byteLength * 3);
  return parseInput(input, options, buffers);
};

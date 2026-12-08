import type { UnsupportedMetadata } from "./types";
import type { FeatureProperty } from "../../core/featureMetadata";
import {
  metadataComponents,
  readMetadataOffset,
  type ColumnValue,
  type FeatureTable,
  type MetadataColumn,
  type MetadataComponent,
  type MetadataOffsets,
  type OffsetComponent,
} from "../featureMetadata";
import { TilesetValidationError } from "../tilesetSource";

const MAX_TABLES = 64;
const MAX_PROPERTIES = 128;
const MAX_ARRAY_VALUES = 1024;
const MAX_STRING_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 32 * 1024 * 1024;
const widths = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
} as const;

type JsonRecord = Record<string, unknown>;
type MetadataBuffer = (index: number) => Uint8Array<ArrayBuffer>;

const invalid = (path: string, reason: string): never => {
  throw new TilesetValidationError(path, reason);
};

const record = (value: unknown, path: string): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : invalid(path, "expected an object");

const optionalRecord = (value: unknown, path: string) =>
  value === undefined ? {} : record(value, path);

const integer = (value: unknown, path: string, maximum = 0xffff_ffff) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= maximum
    ? value
    : invalid(path, "expected a bounded unsigned integer");

const identifier = (value: unknown, path: string) =>
  typeof value === "string" && value.length > 0 && value.length <= 1024
    ? value
    : invalid(path, "expected an identifier");

const componentType = (value: unknown, path: string) => {
  const component = identifier(value, path);
  if (!Object.hasOwn(metadataComponents, component))
    invalid(path, "unsupported metadata componentType");
  return component as MetadataComponent;
};

const dataView = (bytes: Uint8Array<ArrayBuffer>) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const makeBudget = () => {
  let bytes = 0;
  let buffers = 0;
  return {
    use(length: number, path: string, buffer = false) {
      bytes += length;
      if (buffer) buffers += length;
      if (bytes > MAX_METADATA_BYTES)
        invalid(path, "feature metadata exceeds the byte limit");
    },
    objects: () => bytes - buffers,
  };
};

type MetadataBudget = ReturnType<typeof makeBudget>;

const checkedJson = (
  value: unknown,
  path: string,
  budget: MetadataBudget,
  depth = 0,
): FeatureProperty => {
  if (depth > 8) invalid(path, "metadata value nesting exceeds the limit");
  budget.use(16, path);
  if (typeof value === "string") {
    if (value.length > MAX_STRING_BYTES)
      invalid(path, "metadata string exceeds the length limit");
    budget.use(value.length * 2, path);
    return value;
  }
  if (typeof value === "boolean" || value === null) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_VALUES)
      invalid(path, "metadata array exceeds the length limit");
    return value.map((item) => checkedJson(item, path, budget, depth + 1));
  }
  const entries = Object.entries(record(value, path));
  if (entries.length > MAX_PROPERTIES)
    invalid(path, "metadata object exceeds the property limit");
  return Object.fromEntries(
    entries.map(([key, child]) => {
      budget.use(key.length * 2, path);
      return [key, checkedJson(child, path, budget, depth + 1)];
    }),
  );
};

const readOffsets = (
  source: Uint8Array<ArrayBuffer>,
  format: unknown,
  count: number,
  path: string,
  maximumDelta: number,
): { offsets: MetadataOffsets; count: number } => {
  const component = componentType(format ?? "UINT32", path);
  if (!component.startsWith("UINT")) invalid(path, "expected unsigned offsets");
  const size = metadataComponents[component];
  const bytes = (count + 1) * size;
  if (source.byteLength !== bytes)
    invalid(path, "incorrect offset byte length");
  const offsets = {
    view: dataView(source),
    component: component as OffsetComponent,
  };
  let previous = readMetadataOffset(offsets, 0);
  if (previous !== 0) invalid(path, "offsets must begin at zero");
  for (let i = 1; i <= count; i += 1) {
    const value = readMetadataOffset(offsets, i);
    if (
      !Number.isSafeInteger(value) ||
      value < previous ||
      value - previous > maximumDelta
    )
      invalid(
        path,
        "offsets are unordered or the value exceeds its size limit",
      );
    previous = value;
  }
  return { offsets, count: previous };
};

const enumColumn = (definition: JsonRecord, path: string) => {
  const component = componentType(definition.valueType ?? "UINT16", path);
  if (component.startsWith("FLOAT")) invalid(path, "expected an integer enum");
  const values = definition.values;
  if (!Array.isArray(values) || !values.length || values.length > 4096)
    return invalid(path, "expected a bounded set of enum members");
  const entries = values.map((entry: unknown) => {
    const { name, value } = record(entry, path);
    if (typeof value !== "number" || !Number.isSafeInteger(value))
      invalid(path, "expected a safe integer enum value");
    return [String(value), identifier(name, path)] as const;
  });
  if (
    new Set(entries.map(([value]) => value)).size !== entries.length ||
    new Set(entries.map(([, name]) => name)).size !== entries.length
  )
    invalid(path, "duplicate enum member");
  return { component, enumNames: Object.fromEntries(entries) };
};

const numeric = (
  bytes: Uint8Array<ArrayBuffer>,
  count: number,
  component: MetadataComponent,
  width: number,
  path: string,
  enumNames?: Readonly<Record<string, string>>,
): ColumnValue => {
  if (bytes.byteLength !== count * width * metadataComponents[component])
    invalid(path, "incorrect metadata value byte length");
  return {
    kind: "numeric",
    view: dataView(bytes),
    component,
    width,
    enumNames,
  };
};

const propertyColumn = (
  field: JsonRecord,
  property: JsonRecord,
  enums: JsonRecord,
  rowCount: number,
  rebase: (index: unknown, path: string) => Uint8Array<ArrayBuffer>,
  budget: MetadataBudget,
  path: string,
): MetadataColumn => {
  let array: number | MetadataOffsets | undefined;
  let count = rowCount;
  if (field.array === true) {
    if (field.count === undefined) {
      const offsetsPath = path + ".arrayOffsets";
      const decoded = readOffsets(
        rebase(property.arrayOffsets, offsetsPath),
        property.arrayOffsetType,
        rowCount,
        offsetsPath,
        MAX_ARRAY_VALUES,
      );
      array = decoded.offsets;
      count = decoded.count;
    } else {
      array = integer(field.count, path, MAX_ARRAY_VALUES);
      if (!array) invalid(path, "fixed arrays must have at least one value");
      count *= array;
    }
  }
  const valuePath = path + ".values";
  const bytes = rebase(property.values, valuePath);
  const type = identifier(field.type, path);
  let value: ColumnValue;
  if (type === "BOOLEAN") {
    if (bytes.byteLength !== Math.ceil(count / 8))
      invalid(path, "incorrect boolean metadata byte length");
    value = { kind: "boolean", bytes };
  } else if (type === "STRING") {
    const offsetsPath = path + ".stringOffsets";
    const { offsets, count: length } = readOffsets(
      rebase(property.stringOffsets, offsetsPath),
      property.stringOffsetType,
      count,
      offsetsPath,
      MAX_STRING_BYTES,
    );
    if (length !== bytes.byteLength)
      invalid(path, "incorrect string byte length");
    value = { kind: "string", bytes, offsets };
  } else if (type === "ENUM") {
    const enumPath = path + ".enumType";
    const name = identifier(field.enumType, enumPath);
    const { component, enumNames } = enumColumn(
      record(enums[name], enumPath),
      enumPath,
    );
    for (const name of Object.values(enumNames))
      budget.use(name.length * 2 + 24, path);
    value = numeric(bytes, count, component, 1, valuePath, enumNames);
  } else {
    if (!Object.hasOwn(widths, type))
      invalid(path, "unsupported metadata type");
    value = numeric(
      bytes,
      count,
      componentType(field.componentType, path),
      widths[type as keyof typeof widths],
      valuePath,
    );
  }
  const fieldValue = (data: unknown) =>
    data === undefined ? undefined : checkedJson(data, path, budget);
  return {
    kind: "binary",
    value,
    array,
    transform: {
      normalized: field.normalized === true,
      offset: fieldValue(property.offset ?? field.offset),
      scale: fieldValue(property.scale ?? field.scale),
      noData: fieldValue(field.noData),
      defaultValue: fieldValue(field.default),
    },
  };
};

export const readStructuralMetadata = (
  raw: unknown,
  rawSchema: unknown,
  getBufferView: MetadataBuffer,
) => {
  const path = "extensions.EXT_structural_metadata";
  const extension = record(raw, path);
  const schema = record(rawSchema ?? extension.schema, path + ".schema");
  const classes = optionalRecord(schema.classes, path + ".schema.classes");
  const enums = optionalRecord(schema.enums, path + ".schema.enums");
  const descriptors = extension.propertyTables;
  if (descriptors === undefined) return { tables: [], bytes: 0 };
  if (!Array.isArray(descriptors) || descriptors.length > MAX_TABLES)
    return invalid(path, "expected a bounded set of property tables");
  const budget = makeBudget();
  const bufferViews = new Map<number, Uint8Array<ArrayBuffer>>();
  const copyBuffer = (input: unknown, path: string) => {
    const index = integer(input, path);
    const existing = bufferViews.get(index);
    if (existing) return existing;
    const source = getBufferView(index);
    budget.use(source.byteLength, path, true);
    const copy = source.slice();
    bufferViews.set(index, copy);
    return copy;
  };
  const tables: FeatureTable[] = descriptors.map((item: unknown, index) => {
    const tablePath = path + ".propertyTables[" + index + "]";
    const descriptor = record(item, tablePath);
    const name = identifier(descriptor.class, tablePath + ".class");
    const definition = record(classes[name], tablePath + ".class");
    const fields = optionalRecord(
      definition.properties,
      tablePath + ".class.properties",
    );
    const stored = optionalRecord(
      descriptor.properties,
      tablePath + ".properties",
    );
    const count = integer(descriptor.count, tablePath + ".count");
    if (
      Object.keys(fields).length > MAX_PROPERTIES ||
      Object.keys(stored).length > MAX_PROPERTIES
    )
      invalid(tablePath, "too many metadata properties");
    for (const key of Object.keys(stored))
      if (!Object.hasOwn(fields, key))
        invalid(tablePath + ".properties", "unknown metadata property");
    const columns: Array<readonly [string, MetadataColumn]> = [];
    for (const [key, data] of Object.entries(fields)) {
      const fieldPath = tablePath + ".properties." + key;
      const field = record(data, fieldPath);
      budget.use(96 + 2 * key.length, fieldPath);
      if (Object.hasOwn(stored, key)) {
        columns.push([
          key,
          propertyColumn(
            field,
            record(stored[key], fieldPath),
            enums,
            count,
            copyBuffer,
            budget,
            fieldPath,
          ),
        ]);
      } else if (field.required === true) {
        invalid(fieldPath, "required metadata property is absent");
      } else if (field.default !== undefined) {
        columns.push([
          key,
          {
            kind: "constant",
            value: checkedJson(field.default, fieldPath, budget),
          },
        ]);
      }
    }
    return { count, columns };
  });
  return { tables, bytes: budget.objects() };
};

const legacyComponents: Readonly<Record<string, MetadataComponent>> = {
  BYTE: "INT8",
  UNSIGNED_BYTE: "UINT8",
  SHORT: "INT16",
  UNSIGNED_SHORT: "UINT16",
  INT: "INT32",
  UNSIGNED_INT: "UINT32",
  FLOAT: "FLOAT32",
  DOUBLE: "FLOAT64",
};

export const readLegacyBatchTable = (
  raw: unknown,
  binary: Uint8Array<ArrayBuffer>,
  count: number,
  path: string,
  onUnsupported?: (finding: UnsupportedMetadata) => void,
) => {
  if (raw === undefined) return { table: { count, columns: [] }, bytes: 0 };
  const input = record(raw, path);
  const extensionsPath = path + ".extensions";
  const hierarchy = "3DTILES_batch_table_hierarchy";
  if (
    input.extensions &&
    Object.hasOwn(record(input.extensions, extensionsPath), hierarchy)
  ) {
    onUnsupported?.({
      feature: hierarchy,
      path: extensionsPath + "." + hierarchy,
    });
  }
  const entries = Object.entries(input).filter(
    ([key]) => key !== "extensions" && key !== "extras",
  );
  if (entries.length > MAX_PROPERTIES)
    invalid(path, "too many batch table properties");
  const budget = makeBudget();
  const columns = entries.map(
    ([key, data]): readonly [string, MetadataColumn] => {
      const columnPath = path + "." + key;
      budget.use(96 + 2 * key.length, columnPath);
      if (Array.isArray(data)) {
        if (data.length !== count)
          invalid(columnPath, "incorrect batch property row count");
        return [
          key,
          {
            kind: "json",
            rows: data.map((value) => checkedJson(value, columnPath, budget)),
          },
        ];
      }
      const descriptor = record(data, columnPath);
      const type = identifier(descriptor.type, columnPath + ".type");
      const format = identifier(
        descriptor.componentType,
        columnPath + ".componentType",
      );
      if (
        !Object.hasOwn(widths, type) ||
        !Object.hasOwn(legacyComponents, format)
      )
        invalid(columnPath, "unsupported binary batch property type");
      const component = legacyComponents[format]!;
      const width = widths[type as keyof typeof widths];
      const offset = integer(descriptor.byteOffset, columnPath + ".byteOffset");
      const length = count * width * metadataComponents[component];
      if (
        offset + length > binary.byteLength ||
        offset % metadataComponents[component]
      )
        invalid(
          columnPath,
          "binary batch property is outside its table or misaligned",
        );
      budget.use(length, columnPath, true);
      const bytes = binary.slice(offset, offset + length);
      return [
        key,
        {
          kind: "binary",
          value: numeric(bytes, count, component, width, columnPath),
        },
      ];
    },
  );
  return { table: { count, columns }, bytes: budget.objects() };
};

import type { FeatureProperty, PickedFeature } from "../core/featureMetadata";

export const metadataComponents = {
  INT8: 1,
  UINT8: 1,
  INT16: 2,
  UINT16: 2,
  INT32: 4,
  UINT32: 4,
  INT64: 8,
  UINT64: 8,
  FLOAT32: 4,
  FLOAT64: 8,
} as const;

export type MetadataComponent = keyof typeof metadataComponents;
export type OffsetComponent = Extract<
  MetadataComponent,
  "UINT8" | "UINT16" | "UINT32" | "UINT64"
>;

export const readMetadataComponent = (
  view: DataView,
  offset: number,
  component: MetadataComponent,
): number | bigint => {
  switch (component) {
    case "INT8":
      return view.getInt8(offset);
    case "UINT8":
      return view.getUint8(offset);
    case "INT16":
      return view.getInt16(offset, true);
    case "UINT16":
      return view.getUint16(offset, true);
    case "INT32":
      return view.getInt32(offset, true);
    case "UINT32":
      return view.getUint32(offset, true);
    case "INT64":
      return view.getBigInt64(offset, true);
    case "UINT64":
      return view.getBigUint64(offset, true);
    case "FLOAT32":
      return view.getFloat32(offset, true);
    case "FLOAT64":
      return view.getFloat64(offset, true);
  }
};

export type MetadataOffsets = {
  readonly view: DataView<ArrayBuffer>;
  readonly component: OffsetComponent;
};

export const readMetadataOffset = (offsets: MetadataOffsets, index: number) =>
  Number(
    readMetadataComponent(
      offsets.view,
      index * metadataComponents[offsets.component],
      offsets.component,
    ),
  );

export type ColumnValue =
  | {
      readonly kind: "numeric";
      readonly view: DataView<ArrayBuffer>;
      readonly component: MetadataComponent;
      readonly width: number;
      readonly enumNames?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "boolean"; readonly bytes: Uint8Array<ArrayBuffer> }
  | {
      readonly kind: "string";
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly offsets: MetadataOffsets;
    };

type ColumnTransform = {
  readonly normalized?: boolean;
  readonly scale?: FeatureProperty;
  readonly offset?: FeatureProperty;
  readonly noData?: FeatureProperty;
  readonly defaultValue?: FeatureProperty;
};

export type MetadataColumn =
  | { readonly kind: "json"; readonly rows: readonly FeatureProperty[] }
  | {
      readonly kind: "binary";
      readonly value: ColumnValue;
      readonly array?: number | MetadataOffsets;
      readonly transform?: ColumnTransform;
    }
  | { readonly kind: "constant"; readonly value: FeatureProperty };

export type FeatureTable = {
  readonly count: number;
  readonly columns: readonly (readonly [string, MetadataColumn])[];
};

export type GeometryFeatureIds = {
  readonly ids?: Uint32Array<ArrayBuffer>;
  readonly count: number;
  readonly nullId?: number;
  readonly table?: FeatureTable;
};

const jsonInteger = (value: bigint): number | string =>
  value <= BigInt(Number.MAX_SAFE_INTEGER) &&
  value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : value.toString();

const sameValue = (left: FeatureProperty, right: FeatureProperty): boolean =>
  left === right ||
  (Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((item, index) => sameValue(item, right[index])));

const childValue = (value: FeatureProperty | undefined, index: number) =>
  Array.isArray(value) ? (value[index] as FeatureProperty | undefined) : value;

const transformed = (
  value: FeatureProperty,
  component: MetadataComponent,
  normalized: boolean,
  scale: FeatureProperty | undefined,
  offset: FeatureProperty | undefined,
): FeatureProperty => {
  if (Array.isArray(value)) {
    return value.map((child, index) =>
      transformed(
        child,
        component,
        normalized,
        childValue(scale, index),
        childValue(offset, index),
      ),
    );
  }
  if (!normalized && scale === undefined && offset === undefined) return value;
  if (typeof value !== "number" && typeof value !== "string") return value;
  const bits = metadataComponents[component] * 8;
  const signed = component.startsWith("INT");
  const maximum = 2 ** (signed ? bits - 1 : bits) - 1;
  const number = normalized
    ? Math.max(signed ? -1 : 0, Number(value) / maximum)
    : Number(value);
  return (
    number * (typeof scale === "number" ? scale : 1) +
    (typeof offset === "number" ? offset : 0)
  );
};

const completeValues = (
  length: number,
  read: (index: number) => FeatureProperty | undefined,
): FeatureProperty[] | undefined => {
  const values = Array.from({ length }, (_, index) => read(index));
  return values.every((value) => value !== undefined) ? values : undefined;
};

const textDecoder = new TextDecoder();
const elementValue = (
  column: ColumnValue,
  index: number,
): FeatureProperty | undefined => {
  if (column.kind === "boolean")
    return ((column.bytes[index >> 3]! >> (index & 7)) & 1) !== 0;
  if (column.kind === "string") {
    const start = readMetadataOffset(column.offsets, index);
    const end = readMetadataOffset(column.offsets, index + 1);
    return textDecoder.decode(column.bytes.subarray(start, end));
  }
  const read = (element: number) => {
    const value = readMetadataComponent(
      column.view,
      element * metadataComponents[column.component],
      column.component,
    );
    if (column.enumNames) return column.enumNames[String(value)];
    return typeof value === "bigint" ? jsonInteger(value) : value;
  };
  if (column.width === 1) return read(index);
  return completeValues(column.width, (component) =>
    read(index * column.width + component),
  );
};

const propertyAt = (
  column: MetadataColumn,
  index: number,
): FeatureProperty | undefined => {
  if (column.kind === "json") return structuredClone(column.rows[index]);
  if (column.kind === "constant") return structuredClone(column.value);
  const array = column.array;
  const start =
    typeof array === "number"
      ? index * array
      : array
        ? readMetadataOffset(array, index)
        : index;
  const end =
    typeof array === "number"
      ? start + array
      : array
        ? readMetadataOffset(array, index + 1)
        : start + 1;
  const raw =
    array === undefined
      ? elementValue(column.value, start)
      : completeValues(end - start, (i) =>
          elementValue(column.value, start + i),
        );
  if (raw === undefined) return;
  const transform = column.transform;
  if (!transform) return raw;
  if (transform.noData !== undefined && sameValue(raw, transform.noData))
    return structuredClone(transform.defaultValue);
  if (column.value.kind !== "numeric" || column.value.enumNames) return raw;
  return transformed(
    raw,
    column.value.component,
    transform.normalized === true,
    transform.scale,
    transform.offset,
  );
};

export const featureBuffers = (
  sets: readonly GeometryFeatureIds[] | undefined,
): ArrayBuffer[] => {
  const buffers = new Set<ArrayBuffer>();
  for (const { ids, table } of sets ?? []) {
    if (ids) buffers.add(ids.buffer);
    for (const [, column] of table?.columns ?? []) {
      if (column.kind !== "binary") continue;
      const { array, value } = column;
      if (array && typeof array === "object") buffers.add(array.view.buffer);
      buffers.add(
        value.kind === "numeric" ? value.view.buffer : value.bytes.buffer,
      );
      if (value.kind === "string") buffers.add(value.offsets.view.buffer);
    }
  }
  return [...buffers];
};

export const pickVertexFeature = (
  sets: readonly GeometryFeatureIds[] | undefined,
  vertex: number,
): PickedFeature | undefined => {
  for (const { ids, count, nullId, table } of sets ?? []) {
    const id = ids ? ids[vertex] : vertex;
    if (id === undefined || id === nullId || id >= count) continue;
    const properties = [];
    if (table && id < table.count) {
      for (const [name, column] of table.columns) {
        const value = propertyAt(column, id);
        if (value !== undefined) properties.push([name, value] as const);
      }
    }
    return { id, properties: Object.fromEntries(properties) };
  }
};

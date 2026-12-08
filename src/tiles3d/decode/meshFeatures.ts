import type { FeatureTable, GeometryFeatureIds } from "../featureMetadata";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";

const path = "extensions.EXT_mesh_features";
const fail = (reason: string): never => {
  throw new TilesetValidationError(path, reason);
};

const featureIndex = (value: unknown, label: string): number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 0xffff_ffff
    ? value
    : fail("invalid " + label);

export const readMeshFeatures = (
  extension: unknown,
  vertexCount: number,
  tables: readonly FeatureTable[],
  getIds: (semantic: string) => ArrayLike<number>,
): readonly GeometryFeatureIds[] => {
  if (!extension || typeof extension !== "object" || Array.isArray(extension))
    return fail("expected an object");
  const sets: unknown = Reflect.get(extension, "featureIds");
  if (!Array.isArray(sets) || !sets.length || sets.length > 8)
    return fail("expected one to eight feature id sets");
  return sets.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return fail("invalid feature id declaration");
    const { featureCount, attribute, texture, propertyTable, nullFeatureId } =
      raw as Record<string, unknown>;
    const count = featureIndex(featureCount, "featureCount");
    if (!count) fail("featureCount must be positive");
    if (texture !== undefined)
      throw new TilesetUnsupportedError("feature id texture", path);
    const nullId =
      nullFeatureId === undefined
        ? undefined
        : featureIndex(nullFeatureId, "nullFeatureId");
    const table =
      propertyTable === undefined
        ? undefined
        : tables[featureIndex(propertyTable, "propertyTable")];
    if (propertyTable !== undefined && (!table || table.count < count))
      fail("propertyTable is missing or has too few rows");
    if (attribute === undefined) {
      if (vertexCount > count) fail("implicit ids exceed featureCount");
      return { count, nullId, table };
    }
    const source = getIds(
      "_FEATURE_ID_" + featureIndex(attribute, "attribute"),
    );
    if (source.length !== vertexCount) fail("feature ids must match POSITION");
    const ids = Uint32Array.from(source, (value) => {
      const id = featureIndex(value, "vertex feature id");
      if (id >= count && id !== nullId)
        fail("vertex feature id exceeds featureCount");
      return id;
    });
    return { ids, count, nullId, table };
  });
};

export const readLegacyFeatureIds = (
  values: ArrayLike<number>,
  vertices: number,
  table: FeatureTable,
  path: string,
): GeometryFeatureIds => {
  if (values.length !== vertices)
    throw new TilesetValidationError(
      path,
      "feature ids must match the geometry count",
    );
  const ids = Uint32Array.from(values, (value) => {
    if (!Number.isSafeInteger(value) || value < 0 || value >= table.count)
      throw new TilesetValidationError(
        path,
        "feature id lies outside its batch table",
      );
    return value;
  });
  return { ids, count: table.count, table };
};

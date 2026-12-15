import {
  ProtobufFormatError,
  WireType,
  createPbfReader,
  expectWire,
  failAt,
  fieldOf,
  readDouble,
  readFloat,
  readInt64,
  readKey,
  readLengthEnd,
  readMessage,
  readString,
  readSVarint,
  readVarint,
  skipField,
  type PbfReader,
} from "./pbf";

export const VECTOR_TILE_EXTENT = 8192;

export class VectorTileFormatError extends Error {
  override name = "VectorTileFormatError";
}

export const GeometryType = {
  Unknown: 0,
  Point: 1,
  LineString: 2,
  Polygon: 3,
} as const;

export type GeometryType = (typeof GeometryType)[keyof typeof GeometryType];

export type VectorValue = string | number | boolean;

/**
 * featureParts indexes parts and partPoints indexes xy pairs. Each part holds one
 * point, line or closed ring.
 */
export type VectorTileLayer = Readonly<{
  name: string;
  version: number;
  extent: number;
  keys: readonly string[];
  values: readonly VectorValue[];
  length: number;
  types: Uint8Array;
  /** NaN denotes an omitted ID. */
  ids: Float64Array;
  /** Each tag span holds alternating key and value indices. */
  tagOffsets: Uint32Array;
  tags: Uint32Array;
  featureParts: Uint32Array;
  partPoints: Uint32Array;
  coordinates: Int32Array;
}>;

export type VectorTile = {
  readonly layers: ReadonlyMap<string, VectorTileLayer>;
};

type VectorDecodeConfig = {
  /** Validate lengths even for layers we skip. */
  readonly layers?: Iterable<string>;
};

const GeometryCommand = { MoveTo: 1, LineTo: 2, ClosePath: 7 } as const;
const COORDINATE_LIMIT = 2 ** 31 - 1;

const readValue = (decoder: PbfReader): VectorValue => {
  let inputValue: VectorValue | undefined;
  while (decoder.pos < decoder.end) {
    const lookupKey = readKey(decoder);
    switch (fieldOf(lookupKey)) {
      case 1:
        expectWire(decoder, lookupKey, WireType.LengthDelimited);
        inputValue = readString(decoder);
        break;
      case 2:
        expectWire(decoder, lookupKey, WireType.Fixed32);
        inputValue = readFloat(decoder);
        break;
      case 3:
        expectWire(decoder, lookupKey, WireType.Fixed64);
        inputValue = readDouble(decoder);
        break;
      case 4:
        expectWire(decoder, lookupKey, WireType.Varint);
        inputValue = readInt64(decoder);
        break;
      case 5:
        expectWire(decoder, lookupKey, WireType.Varint);
        inputValue = readVarint(decoder);
        break;
      case 6:
        expectWire(decoder, lookupKey, WireType.Varint);
        inputValue = readSVarint(decoder);
        break;
      case 7:
        expectWire(decoder, lookupKey, WireType.Varint);
        inputValue = readVarint(decoder) !== 0;
        break;
      default:
        skipField(decoder, lookupKey);
    }
  }
  return inputValue ?? failAt(decoder, "Value message contains no data");
};

type FeatureRange = { readonly start: number; readonly end: number };

const parseLayer = (
  decoder: PbfReader,
  fieldName: string,
  mapFeatures: readonly FeatureRange[],
  featureBytes: number,
  propertyNames: readonly string[],
  items: readonly VectorValue[],
  revision: number,
  tileExtent: number,
): VectorTileLayer => {
  const length = mapFeatures.length;
  const featureTypes = new Uint8Array(length);
  const featureIds = new Float64Array(length).fill(Number.NaN);
  const propertyOffsets = new Uint32Array(length + 1);
  const geometryParts = new Uint32Array(length + 1);
  const tags: number[] = [];
  // Each point or part needs at least one byte, including ClosePath.
  const coordinates = new Int32Array(2 * featureBytes);
  const partPoints = new Uint32Array(featureBytes + 1);
  const scaleFactor = VECTOR_TILE_EXTENT / tileExtent;
  let vertices = 0;
  let pieces = 0;

  for (let itemIndex = 0; itemIndex < length; itemIndex++) {
    const featureSpan = mapFeatures[itemIndex]!;
    const message: PbfReader = {
      ...decoder,
      pos: featureSpan.start,
      end: featureSpan.end,
    };
    let kind = 0;
    let geometryStart = 0;
    let geometryEnd = 0;
    propertyOffsets[itemIndex] = tags.length;
    while (message.pos < message.end) {
      const lookupKey = readKey(message);
      switch (fieldOf(lookupKey)) {
        case 1:
          expectWire(message, lookupKey, WireType.Varint);
          featureIds[itemIndex] = readVarint(message);
          break;
        case 2: {
          expectWire(message, lookupKey, WireType.LengthDelimited);
          const stop = readLengthEnd(message);
          while (message.pos < stop) {
            const propertyIndex = readVarint(message);
            const valueIndex = message.pos < stop ? readVarint(message) : -1;
            if (valueIndex < 0)
              failAt(message, "Feature has an unpaired tag index");
            if (propertyIndex >= propertyNames.length)
              failAt(message, "Feature has invalid key index " + propertyIndex);
            if (valueIndex >= items.length)
              failAt(message, "Feature has invalid value index " + valueIndex);
            tags.push(propertyIndex, valueIndex);
          }
          if (message.pos !== stop)
            failAt(message, "Tags cross the field boundary");
          break;
        }
        case 3:
          expectWire(message, lookupKey, WireType.Varint);
          kind = readVarint(message);
          if (kind > 3) failAt(message, "Invalid geometry type " + kind);
          break;
        case 4:
          expectWire(message, lookupKey, WireType.LengthDelimited);
          geometryEnd = readLengthEnd(message);
          geometryStart = message.pos;
          message.pos = geometryEnd;
          break;
        default:
          skipField(message, lookupKey);
      }
    }
    featureTypes[itemIndex] = kind;
    geometryParts[itemIndex] = pieces;
    if (geometryStart === geometryEnd && kind !== GeometryType.Unknown)
      failAt(message, "Feature " + itemIndex + " lacks geometry");
    const shape: PbfReader = {
      ...decoder,
      pos: geometryStart,
      end: geometryEnd,
    };
    let x = 0;
    let y = 0;
    let partOffset = -1;
    while (shape.pos < shape.end) {
      const commandHeader = readVarint(shape);
      const command = commandHeader & 7;
      const count = Math.floor(commandHeader / 8);
      if (
        command === GeometryCommand.MoveTo ||
        command === GeometryCommand.LineTo
      ) {
        if (count === 0)
          failAt(shape, "Geometry command with zero repeat count");
        if (command === GeometryCommand.LineTo && partOffset < 0)
          failAt(shape, "LineTo requires a preceding MoveTo");
        if (2 * count > shape.end - shape.pos)
          failAt(
            shape,
            "Geometry command count " + count + " exceeds available geometry",
          );
        for (let step = 0; step < count; step++) {
          x += readSVarint(shape);
          y += readSVarint(shape);
          const tileX = Math.round(x * scaleFactor);
          const tileY = Math.round(y * scaleFactor);
          if (
            Math.abs(tileX) > COORDINATE_LIMIT ||
            Math.abs(tileY) > COORDINATE_LIMIT
          )
            failAt(shape, "Geometry coordinate exceeds range");
          if (command === GeometryCommand.MoveTo) {
            partOffset = vertices;
            partPoints[pieces++] = vertices;
          }
          coordinates[2 * vertices] = tileX;
          coordinates[2 * vertices + 1] = tileY;
          vertices++;
        }
      } else if (command === GeometryCommand.ClosePath) {
        if (count !== 1)
          failAt(shape, "ClosePath expects one repeat but received " + count);
        if (partOffset < 0)
          failAt(shape, "ClosePath requires a preceding MoveTo");
        coordinates[2 * vertices] = coordinates[2 * partOffset]!;
        coordinates[2 * vertices + 1] = coordinates[2 * partOffset + 1]!;
        vertices++;
      } else failAt(shape, "Invalid geometry command " + command);
    }
  }
  propertyOffsets[length] = tags.length;
  geometryParts[length] = pieces;
  partPoints[pieces] = vertices;
  return {
    name: fieldName,
    version: revision,
    extent: tileExtent,
    keys: propertyNames,
    values: items,
    length,
    types: featureTypes,
    ids: featureIds,
    tagOffsets: propertyOffsets,
    tags: Uint32Array.from(tags),
    featureParts: geometryParts,
    partPoints: partPoints.slice(0, pieces + 1),
    coordinates: coordinates.slice(0, 2 * vertices),
  };
};

const loadLayer = (
  decoder: PbfReader,
  requestedLayers: ReadonlySet<string> | undefined,
): VectorTileLayer | undefined => {
  let fieldName: string | undefined;
  let revision = 1;
  let tileExtent = 4096;
  const propertyNames: string[] = [];
  const items: VectorValue[] = [];
  const mapFeatures: FeatureRange[] = [];
  let featureBytes = 0;
  // The extent may arrive after the features.
  while (decoder.pos < decoder.end) {
    const lookupKey = readKey(decoder);
    switch (fieldOf(lookupKey)) {
      case 1:
        expectWire(decoder, lookupKey, WireType.LengthDelimited);
        fieldName = readString(decoder);
        if (requestedLayers && !requestedLayers.has(fieldName))
          return undefined;
        break;
      case 2: {
        expectWire(decoder, lookupKey, WireType.LengthDelimited);
        const stop = readLengthEnd(decoder);
        mapFeatures.push({ start: decoder.pos, end: stop });
        featureBytes += stop - decoder.pos;
        decoder.pos = stop;
        break;
      }
      case 3:
        expectWire(decoder, lookupKey, WireType.LengthDelimited);
        propertyNames.push(readString(decoder));
        break;
      case 4:
        expectWire(decoder, lookupKey, WireType.LengthDelimited);
        items.push(readValue(readMessage(decoder)));
        break;
      case 5:
        expectWire(decoder, lookupKey, WireType.Varint);
        tileExtent = readVarint(decoder);
        break;
      case 15:
        expectWire(decoder, lookupKey, WireType.Varint);
        revision = readVarint(decoder);
        break;
      default:
        skipField(decoder, lookupKey);
    }
  }
  if (fieldName === undefined) failAt(decoder, "Missing layer name");
  if (revision !== 1 && revision !== 2)
    failAt(
      decoder,
      "Layer " + fieldName + " cannot decode version " + revision,
    );
  if (tileExtent === 0)
    failAt(decoder, "Layer " + fieldName + " requires a positive extent");
  return parseLayer(
    decoder,
    fieldName!,
    mapFeatures,
    featureBytes,
    propertyNames,
    items,
    revision,
    tileExtent,
  );
};

/**
 * Decode MVT 2.1 into transferable arrays. The last layer of each name wins. Malformed
 * tiles throw VectorTileFormatError.
 */
export const decodeVectorTile = (
  payload: Uint8Array | ArrayBuffer,
  settings: VectorDecodeConfig = {},
): VectorTile => {
  const requestedLayers = settings.layers
    ? new Set(settings.layers)
    : undefined;
  const decoder = createPbfReader(payload);
  const mapLayers = new Map<string, VectorTileLayer>();
  try {
    while (decoder.pos < decoder.end) {
      const lookupKey = readKey(decoder);
      if (fieldOf(lookupKey) !== 3) {
        skipField(decoder, lookupKey);
        continue;
      }
      expectWire(decoder, lookupKey, WireType.LengthDelimited);
      const layer = loadLayer(readMessage(decoder), requestedLayers);
      if (layer) mapLayers.set(layer.name, layer);
    }
  } catch (failure) {
    if (failure instanceof ProtobufFormatError)
      throw new VectorTileFormatError(
        "Cannot decode vector tile. " + failure.message,
        {
          cause: failure,
        },
      );
    throw failure;
  }
  return { layers: mapLayers };
};

/** Repeated keys take the last value. */
export const featureProperties = (
  mapLayer: VectorTileLayer,
  mapFeature: number,
): Record<string, VectorValue> => {
  const { tags, keys, values: items } = mapLayer;
  const attributes = Object.create(null) as Record<string, VectorValue>;
  for (
    let layerIndex = mapLayer.tagOffsets[mapFeature]!;
    layerIndex < mapLayer.tagOffsets[mapFeature + 1]!;
    layerIndex += 2
  )
    attributes[keys[tags[layerIndex]!]!] = items[tags[layerIndex + 1]!]!;
  return attributes;
};

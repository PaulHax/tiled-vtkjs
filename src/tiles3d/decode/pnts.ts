import { PNTS_HEADER_BYTES } from "../inspectionContent";
import { type Mat4 } from "../../core/mat4";
import { flattenPointsToRtc } from "../rtc";
import {
  maxDecodedPointBytes,
  type PointTileData,
} from "../../core/pointTileData";
import {
  MAX_TILESET_CONTENT_BYTES,
  MAX_TILESET_DOCUMENT_BYTES,
} from "../tilesetLimits";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";

import type { GeometryFeatureIds } from "../featureMetadata";
import { readLegacyBatchTable } from "./metadataTables";
import { readLegacyFeatureIds } from "./meshFeatures";
import type { UnsupportedMetadata } from "./types";

const MAX_POINT_COUNT = Math.floor(
  MAX_TILESET_CONTENT_BYTES / maxDecodedPointBytes,
);
const DRACO_EXTENSION = "3DTILES_draco_point_compression";
const POSITION = ["POSITION", "POSITION_QUANTIZED"] as const;
const COLOR = ["RGB", "RGBA", "RGB565", "CONSTANT_RGBA"] as const;
const NORMAL = ["NORMAL", "NORMAL_OCT16P"] as const;
const DRACO_COMPONENTS: Readonly<Record<string, number>> = {
  POSITION: 3,
  RGB: 3,
  RGBA: 4,
  NORMAL: 3,
  BATCH_ID: 1,
};

type DracoPointAttributes = Readonly<
  Record<string, Float32Array | Uint8Array | Uint32Array>
>;

export type DecodePntsOptions = {
  pickMetadata?: boolean;
  onUnsupportedMetadata?: (finding: UnsupportedMetadata) => void;
  reserveMemory?: (bytes: number) => Promise<void>;
  decodeDraco?: (
    bytes: Uint8Array<ArrayBuffer>,
    properties: Readonly<Record<string, number>>,
    pointCount: number,
    path: string,
  ) => Promise<DracoPointAttributes>;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const natural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const vector = (value: unknown, size: number): value is number[] =>
  Array.isArray(value) &&
  value.length === size &&
  value.every(
    (component) => typeof component === "number" && Number.isFinite(component),
  );

const sectionView = (
  bytes: Uint8Array<ArrayBuffer>,
  offset: number,
  length: number,
): DataView => new DataView(bytes.buffer, bytes.byteOffset + offset, length);

export const decodePnts = async (
  bytes: Uint8Array<ArrayBuffer>,
  transform: Mat4,
  path: string,
  options: DecodePntsOptions = {},
): Promise<
  PointTileData & {
    readonly features?: readonly GeometryFeatureIds[];
    readonly metadataObjectBytes?: number;
  }
> => {
  const bad = (field: string, reason: string): never => {
    throw new TilesetValidationError(field ? path + "." + field : path, reason);
  };
  if (bytes.byteLength < PNTS_HEADER_BYTES) bad("", "truncated PNTS header");
  const header = sectionView(bytes, 0, PNTS_HEADER_BYTES);
  if (header.getUint32(0) !== 0x706e7473) bad("", "invalid PNTS magic");
  const version = header.getUint32(4, true);
  if (version !== 1) throw new TilesetUnsupportedError("PNTS version", path);
  const length = header.getUint32(8, true);
  if (length !== bytes.byteLength || length > MAX_TILESET_CONTENT_BYTES) {
    bad("", "PNTS declared length does not match its bounded payload");
  }
  const featureJsonBytes = header.getUint32(12, true);
  const featureBinaryBytes = header.getUint32(16, true);
  const batchJsonBytes = header.getUint32(20, true);
  const batchBinaryBytes = header.getUint32(24, true);
  if (
    PNTS_HEADER_BYTES +
      featureJsonBytes +
      featureBinaryBytes +
      batchJsonBytes +
      batchBinaryBytes !==
    length
  ) {
    bad("", "PNTS sections do not fill the declared payload");
  }
  if (
    featureJsonBytes > MAX_TILESET_DOCUMENT_BYTES ||
    batchJsonBytes > MAX_TILESET_DOCUMENT_BYTES
  ) {
    bad("", "PNTS table JSON exceeds the document byte limit");
  }
  await options.reserveMemory?.(featureJsonBytes * 3);
  let table: unknown;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(PNTS_HEADER_BYTES, PNTS_HEADER_BYTES + featureJsonBytes),
    );
    table = JSON.parse(json) as unknown;
  } catch {
    bad("featureTable", "invalid PNTS feature table JSON");
  }
  if (!record(table)) return bad("featureTable", "expected an object");
  const binaryStart = PNTS_HEADER_BYTES + featureJsonBytes;
  const binary = sectionView(bytes, binaryStart, featureBinaryBytes);
  const range = (offset: unknown, size: number, field: string): number => {
    if (
      !natural(offset) ||
      size > binary.byteLength ||
      offset > binary.byteLength - size
    ) {
      return bad(field, "attribute range lies outside the PNTS feature binary");
    }
    return offset;
  };
  const global = (field: string, size: 1 | 3 | 4): unknown => {
    const data = table[field];
    if (!record(data)) return data;
    const width = size === 4 ? 1 : 4;
    const offset = range(data.byteOffset, width * size, field);
    if (offset % width)
      bad(field, "attribute byteOffset is not component aligned");
    if (size === 1) return binary.getUint32(offset, true);
    return Array.from({ length: size }, (_, index) =>
      size === 4
        ? binary.getUint8(offset + index)
        : binary.getFloat32(offset + index * 4, true),
    );
  };
  const declaredCount = global("POINTS_LENGTH", 1);
  if (
    !natural(declaredCount) ||
    declaredCount === 0 ||
    declaredCount > MAX_POINT_COUNT
  ) {
    return bad(
      "POINTS_LENGTH",
      "expected a positive point count within the tile byte limit",
    );
  }

  const count: number = declaredCount;
  const attribute = (
    semantic: string,
    bytesPerPoint: number,
    componentBytes: number,
  ): number | undefined => {
    const descriptor = table[semantic];
    if (descriptor === undefined) return undefined;
    if (!record(descriptor))
      return bad(semantic, "expected an attribute byteOffset object");
    const offset = range(
      descriptor.byteOffset,
      count * bytesPerPoint,
      semantic,
    );
    if (offset % componentBytes)
      bad(semantic, "attribute byteOffset is not component aligned");
    return offset;
  };
  const extensionPath = "extensions." + DRACO_EXTENSION;
  const extensions = table.extensions;
  if (extensions !== undefined && !record(extensions)) {
    bad("extensions", "expected a feature extension object");
  }
  const draco = record(extensions) ? extensions[DRACO_EXTENSION] : undefined;
  const properties: Record<string, number> = Object.create(null);
  let compressed: Uint8Array<ArrayBuffer> | undefined;
  if (draco !== undefined) {
    if (
      !record(draco) ||
      !record(draco.properties) ||
      !natural(draco.byteLength) ||
      draco.byteLength === 0
    ) {
      return bad(
        extensionPath,
        "expected Draco properties and a non-empty byte range",
      );
    }
    for (const [semantic, id] of Object.entries(draco.properties)) {
      if (!Object.hasOwn(DRACO_COMPONENTS, semantic)) {
        throw new TilesetUnsupportedError(
          "PNTS Draco " + semantic,
          path + "." + extensionPath,
        );
      }
      if (!natural(id) || id > 0xffff_ffff) {
        bad(
          extensionPath,
          "Draco property identifiers must be unsigned 32-bit integers",
        );
      } else {
        if (semantic !== "BATCH_ID" || options.pickMetadata)
          properties[semantic] = id;
      }
    }
    const offset = range(draco.byteOffset, draco.byteLength, extensionPath);
    compressed = bytes.subarray(
      binaryStart + offset,
      binaryStart + offset + draco.byteLength,
    );
  }

  const variant = <T extends string>(names: readonly T[]): T | undefined => {
    const provided = names.filter(
      (name) => table[name] !== undefined || Object.hasOwn(properties, name),
    );
    if (provided.length > 1)
      bad(provided[0]!, "conflicting point attribute encodings");
    return provided[0];
  };
  const position = variant(POSITION);
  if (position === undefined)
    return bad("POSITION", "missing PNTS point positions");
  const color = variant(COLOR);
  const normal = variant(NORMAL);
  const dracoHas = (semantic: string): boolean =>
    Object.hasOwn(properties, semantic);
  // A compressed property can retain its original feature-table declaration.
  const positionOffset = dracoHas(position)
    ? undefined
    : attribute(
        position,
        position === "POSITION" ? 12 : 6,
        position === "POSITION" ? 4 : 2,
      );
  const colorOffset =
    color === undefined || color === "CONSTANT_RGBA" || dracoHas(color)
      ? undefined
      : attribute(
          color,
          { RGB: 3, RGBA: 4, RGB565: 2 }[color],
          color === "RGB565" ? 2 : 1,
        );
  const normalOffset =
    normal === undefined || dracoHas(normal)
      ? undefined
      : attribute(
          normal,
          normal === "NORMAL" ? 12 : 2,
          normal === "NORMAL" ? 4 : 1,
        );
  const quantOffset = global("QUANTIZED_VOLUME_OFFSET", 3);
  const quantScale = global("QUANTIZED_VOLUME_SCALE", 3);
  if (
    position === "POSITION_QUANTIZED" &&
    (!vector(quantOffset, 3) ||
      !vector(quantScale, 3) ||
      quantScale.some((value) => value < 0))
  ) {
    bad(
      position,
      "quantized positions need finite volume offset and nonnegative scale",
    );
  }
  const rtc = global("RTC_CENTER", 3) ?? [0, 0, 0];
  if (!vector(rtc, 3))
    return bad("RTC_CENTER", "expected three finite components");
  const refuseAlpha = (semantic: string): never => {
    throw new TilesetUnsupportedError(
      "prepared point alpha",
      path + "." + semantic,
    );
  };
  const constant =
    color === "CONSTANT_RGBA" ? global("CONSTANT_RGBA", 4) : undefined;
  if (color === "CONSTANT_RGBA") {
    if (
      !vector(constant, 4) ||
      constant.some((value) => !natural(value) || value > 255)
    ) {
      return bad(color, "expected four unsigned byte components");
    }
    if (constant[3] !== 255) refuseAlpha(color);
  }
  if (color === "RGBA" && colorOffset !== undefined) {
    for (let index = 0; index < count; index += 1) {
      if (binary.getUint8(colorOffset + index * 4 + 3) !== 255)
        refuseAlpha(color);
    }
  }

  // RTC positioning, decoded RGB, and progressive ordering coexist briefly.
  const dracoScratch = compressed ? compressed.byteLength + count * 32 : 0;
  await options.reserveMemory?.(count * 68 + dracoScratch);
  let decoded: DracoPointAttributes | undefined;
  if (compressed) {
    if (!options.decodeDraco) {
      throw new TilesetUnsupportedError(
        DRACO_EXTENSION,
        path + "." + extensionPath,
      );
    }
    decoded = await options.decodeDraco(
      compressed,
      properties,
      count,
      path + "." + extensionPath,
    );
    for (const semantic of Object.keys(properties)) {
      const values = decoded[semantic];
      const expected = DRACO_COMPONENTS[semantic]! * count;
      const validType =
        semantic === "POSITION" || semantic === "NORMAL"
          ? values instanceof Float32Array
          : semantic === "BATCH_ID"
            ? values instanceof Uint32Array
            : values instanceof Uint8Array;
      if (!validType || values?.length !== expected)
        bad(
          extensionPath,
          "Draco property does not match its declared point count or type",
        );
    }
  }
  const dracoPositions = decoded?.POSITION;
  const dracoNormals = decoded?.NORMAL;
  const input =
    position === "POSITION_QUANTIZED"
      ? new Float64Array(count * 3)
      : dracoPositions instanceof Float32Array
        ? dracoPositions
        : new Float32Array(count * 3);
  if (positionOffset !== undefined) {
    if (position === "POSITION_QUANTIZED") {
      const offset = quantOffset as number[];
      const scale = quantScale as number[];
      for (let index = 0; index < input.length; index += 1) {
        const axis = index % 3;
        input[index] =
          offset[axis]! +
          (binary.getUint16(positionOffset + index * 2, true) * scale[axis]!) /
            65535;
      }
    } else {
      for (let index = 0; index < input.length; index += 1) {
        const value = binary.getFloat32(positionOffset + index * 4, true);
        if (!Number.isFinite(value)) bad(position, "position must be finite");
        input[index] = value;
      }
    }
  }
  if (dracoPositions?.some((value) => !Number.isFinite(value))) {
    bad("POSITION", "Draco position must be finite");
  }
  const localToTile: Mat4 = [
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    rtc[0]!,
    rtc[1]!,
    rtc[2]!,
    1,
  ];
  let local: ReturnType<typeof flattenPointsToRtc>;
  try {
    local = flattenPointsToRtc(input, transform, localToTile);
  } catch {
    return bad(position, "point transform produced an invalid coordinate");
  }
  if (local.positions.some((value) => !Number.isFinite(value))) {
    bad(position, "point range exceeds the renderer coordinate precision");
  }
  const metadata = options.pickMetadata ? await loadMetadata() : undefined;
  return {
    ...local,
    pointCount: count,
    ...colors(),
    ...(metadata
      ? {
          features: [metadata.features],
          metadataObjectBytes: metadata.bytes,
          sourcePointIndices: Uint32Array.from(
            { length: count },
            (_, index) => index,
          ),
        }
      : {}),
  };

  async function loadMetadata() {
    if (!record(table)) return;
    const batchId = table.BATCH_ID;
    const compressedIds = decoded?.BATCH_ID;
    const batched = batchId !== undefined || compressedIds !== undefined;
    if (!batched && !batchJsonBytes) return;
    const total = batched ? global("BATCH_LENGTH", 1) : count;
    if (!natural(total) || total === 0 || total > 0xffff_ffff)
      return bad("BATCH_LENGTH", "expected a bounded positive batch count");
    const jsonStart = binaryStart + featureBinaryBytes;
    const binaryStartOfTable = jsonStart + batchJsonBytes;
    await options.reserveMemory?.(
      batchJsonBytes * 3 + batchBinaryBytes + count * 8,
    );
    let batchTable: unknown;
    if (batchJsonBytes) {
      try {
        batchTable = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            bytes.subarray(jsonStart, binaryStartOfTable),
          ),
        );
      } catch {
        return bad("batchTable", "invalid PNTS batch table JSON");
      }
    }
    const batch = readLegacyBatchTable(
      batchTable,
      bytes.subarray(binaryStartOfTable),
      total,
      path + ".batchTable",
      options.onUnsupportedMetadata,
    );
    if (compressedIds) {
      return {
        features: readLegacyFeatureIds(
          compressedIds,
          count,
          batch.table,
          path + ".BATCH_ID",
        ),
        bytes: batch.bytes,
      };
    }
    if (batchId === undefined)
      return {
        features: { count: total, table: batch.table },
        bytes: batch.bytes,
      };
    if (!record(batchId))
      return bad("BATCH_ID", "expected an attribute byteOffset object");
    const component = batchId.componentType ?? "UNSIGNED_SHORT";
    const width =
      component === "UNSIGNED_BYTE"
        ? 1
        : component === "UNSIGNED_SHORT"
          ? 2
          : component === "UNSIGNED_INT"
            ? 4
            : 0;
    if (!width) return bad("BATCH_ID", "unsupported batch id component type");
    const offset = attribute("BATCH_ID", width, width)!;
    const ids = new Uint32Array(count);
    for (let index = 0; index < count; index += 1) {
      const start = offset + index * width;
      ids[index] =
        width === 1
          ? binary.getUint8(start)
          : width === 2
            ? binary.getUint16(start, true)
            : binary.getUint32(start, true);
    }
    return {
      features: readLegacyFeatureIds(
        ids,
        count,
        batch.table,
        path + ".BATCH_ID",
      ),
      bytes: batch.bytes,
    };
  }

  function colors(): Pick<PointTileData, "rgb"> {
    if (dracoNormals?.some((value) => !Number.isFinite(value)))
      bad("NORMAL", "normal must be finite");
    if (normal === "NORMAL" && normalOffset !== undefined) {
      for (let index = 0; index < count * 3; index += 1) {
        if (!Number.isFinite(binary.getFloat32(normalOffset + index * 4, true)))
          bad(normal, "normal must be finite");
      }
    }
    if (color === undefined) return {};
    const rgb = new Uint8Array(count * 3);
    const decodedColor = decoded?.[color];
    for (let index = 0; index < count; index += 1) {
      const output = index * 3;
      if (color === "CONSTANT_RGBA") {
        rgb[output] = (constant as number[])[0]!;
        rgb[output + 1] = (constant as number[])[1]!;
        rgb[output + 2] = (constant as number[])[2]!;
      } else if (color === "RGB565") {
        const packed = binary.getUint16(colorOffset! + index * 2, true);
        rgb[output] = Math.round((((packed >>> 11) & 31) * 255) / 31);
        rgb[output + 1] = Math.round((((packed >>> 5) & 63) * 255) / 63);
        rgb[output + 2] = Math.round(((packed & 31) * 255) / 31);
      } else {
        const inputOffset = index * (color === "RGB" ? 3 : 4);
        const component = (channel: number) =>
          decodedColor?.[inputOffset + channel] ??
          binary.getUint8(colorOffset! + inputOffset + channel);
        if (color === "RGBA" && component(3) !== 255) refuseAlpha(color);
        rgb[output] = component(0);
        rgb[output + 1] = component(1);
        rgb[output + 2] = component(2);
      }
    }
    return { rgb };
  }
};

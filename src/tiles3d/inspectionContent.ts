export const PNTS_HEADER_BYTES = 28;
import { TilesetValidationError } from "./tilesetSource";

export const MAX_INSPECTION_PREFIX = 128 * 1024;

export type BinaryTileType =
  | "glb"
  | "b3dm"
  | "cmpt"
  | "i3dm"
  | "pnts"
  | "subtree"
  | "gzip";

const magicTypes: ReadonlyMap<number, BinaryTileType> = new Map([
  [0x46546c67, "glb"],
  [0x6d643362, "b3dm"],
  [0x74706d63, "cmpt"],
  [0x6d643369, "i3dm"],
  [0x73746e70, "pnts"],
  [0x74627573, "subtree"],
]);

const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export const binaryTileType = (
  bytes: Uint8Array,
): BinaryTileType | undefined =>
  bytes[0] === 0x1f && bytes[1] === 0x8b
    ? "gzip"
    : bytes.length >= 4
      ? magicTypes.get(viewOf(bytes).getUint32(0, true))
      : undefined;

const whitespace = (value: number) =>
  value === 0x20 || value === 0x09 || value === 0x0a || value === 0x0d;

export const jsonObjectStart = (bytes: Uint8Array): number => {
  let index =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (index < bytes.length && whitespace(bytes[index]!)) index += 1;
  return bytes[index] === 0x7b ? index : -1;
};

type ContentSpan = {
  readonly partial: boolean;
  readonly bodyBytes?: number;
  readonly resourceBytes?: number;
};

const byteLength = (value: string): number | undefined => {
  if (!/^\d+$/u.test(value)) return undefined;
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
};

const contentSpan = (response: Response, path: string): ContentSpan => {
  const lengthHeader = response.headers.get("Content-Length");
  const bodyBytes =
    lengthHeader === null ? undefined : byteLength(lengthHeader);
  const encoding = response.headers.get("Content-Encoding");
  const identity = !encoding || encoding.toLowerCase() === "identity";
  if (response.status !== 206) {
    return {
      partial: false,
      bodyBytes: identity ? bodyBytes : undefined,
      resourceBytes: identity ? bodyBytes : undefined,
    };
  }
  const range = /^bytes 0-(\d+)\/(\d+|\*)$/u.exec(
    response.headers.get("Content-Range") ?? "",
  );
  const end = range && byteLength(range[1]!);
  const size = range && range[2] !== "*" ? byteLength(range[2]!) : undefined;
  if (
    !identity ||
    !range ||
    end === null ||
    end === undefined ||
    end >= MAX_INSPECTION_PREFIX ||
    (range[2] !== "*" && (size === undefined || end >= size)) ||
    (lengthHeader !== null && bodyBytes !== end + 1)
  ) {
    throw new TilesetValidationError(path, "invalid 206 Content-Range");
  }
  return { partial: true, bodyBytes: end + 1, resourceBytes: size };
};

type GlbHeader = { readonly version: number; readonly jsonEnd?: number };

export const glbHeader = (
  bytes: Uint8Array,
  path: string,
  resourceBytes?: number,
): GlbHeader | undefined => {
  if (bytes.length < 12) return undefined;
  const view = viewOf(bytes);
  const version = view.getUint32(4, true);
  const size = view.getUint32(8, true);
  if (size < 20 || (resourceBytes !== undefined && size !== resourceBytes)) {
    throw new TilesetValidationError(path, "invalid GLB declared length");
  }
  if (version !== 2) return { version };
  if (bytes.length < 20) return undefined;
  const jsonLength = view.getUint32(12, true);
  const jsonEnd = 20 + jsonLength;
  if (
    view.getUint32(16, true) !== 0x4e4f534a ||
    jsonLength < 4 ||
    jsonLength % 4 !== 0 ||
    jsonEnd > size
  ) {
    throw new TilesetValidationError(path, "invalid GLB JSON chunk header");
  }
  return { version, jsonEnd };
};

export const BATCHED_HEADER_BYTES = 28;

export const batchedTableOffsets = (
  bytes: Uint8Array,
): readonly [number, number, number, number, number] | undefined => {
  if (bytes.length < BATCHED_HEADER_BYTES) return undefined;
  const view = viewOf(bytes);
  const featureBinary = BATCHED_HEADER_BYTES + view.getUint32(12, true);
  const batchJson = featureBinary + view.getUint32(16, true);
  const batchBinary = batchJson + view.getUint32(20, true);
  const glb = batchBinary + view.getUint32(24, true);
  return [BATCHED_HEADER_BYTES, featureBinary, batchJson, batchBinary, glb];
};

/** Only the GLB JSON chunk is needed, even when a server sends a full body. */
const prefixTarget = (
  bytes: Uint8Array,
  path: string,
  resourceBytes: number | undefined,
): number | undefined => {
  const type = binaryTileType(bytes);
  if (type === "glb") {
    const header = glbHeader(bytes, path, resourceBytes);
    return header && (header.jsonEnd ?? 12);
  }
  if (type === "b3dm") {
    const offset = batchedTableOffsets(bytes)?.at(-1);
    if (offset === undefined) return BATCHED_HEADER_BYTES;
    if (offset + 12 > viewOf(bytes).getUint32(8, true))
      return BATCHED_HEADER_BYTES;
    if (bytes.length < offset + 12) return offset + 12;
    const glb = bytes.subarray(offset);
    if (binaryTileType(glb) !== "glb") return offset + 12;
    const header = glbHeader(glb, path);
    return offset + (header?.jsonEnd ?? (header ? 12 : 20));
  }
  if (type === "cmpt") {
    if (bytes.length < 16) return 16;
    const declared = viewOf(bytes).getUint32(8, true);
    return declared >= 16 && declared <= MAX_INSPECTION_PREFIX ? declared : 16;
  }
  if (type === "gzip") return 10;
  if (type === "subtree") return 24;
  if (type !== undefined) return 12;
};

export type ContentPrefix = {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly complete: boolean;
  readonly resourceBytes?: number;
};

export const readContentPrefix = async (
  response: Response,
  path: string,
): Promise<ContentPrefix> => {
  const reader = response.body?.getReader();
  const storage = new Uint8Array(MAX_INSPECTION_PREFIX);
  let length = 0;
  let ended = !reader;
  try {
    const span = contentSpan(response, path);
    while (reader && length < storage.length) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      const count = Math.min(value.length, storage.length - length);
      storage.set(value.subarray(0, count), length);
      length += count;
      const target = prefixTarget(
        storage.subarray(0, length),
        path,
        span.resourceBytes,
      );
      if (target !== undefined && (target <= length || target > storage.length))
        break;
    }
    if (
      span.bodyBytes !== undefined &&
      (length > span.bodyBytes || (ended && length !== span.bodyBytes))
    ) {
      throw new TilesetValidationError(
        path,
        "truncated or inconsistent content response",
      );
    }
    const resourceBytes =
      span.resourceBytes ?? (!span.partial && ended ? length : undefined);
    return {
      bytes: storage.subarray(0, length),
      complete: resourceBytes !== undefined && length === resourceBytes,
      resourceBytes,
    };
  } catch (error) {
    if (error instanceof TilesetValidationError) throw error;
    throw new TilesetValidationError(
      path,
      "could not read the content response",
    );
  } finally {
    if (!ended) void reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
};

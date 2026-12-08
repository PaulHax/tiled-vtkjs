import {
  binaryTileType,
  glbHeader,
  jsonObjectStart,
} from "../inspectionContent";
import {
  MAX_TILESET_CONTENT_BYTES,
  MAX_TILESET_DOCUMENT_BYTES,
} from "../tilesetLimits";
import { parseTilesetDocument, TilesetValidationError } from "../tilesetSource";
import { TileDecodeError } from "./types";

export type StagedTileGeometry = {
  readonly kind: "gltf" | "b3dm" | "cmpt" | "pnts";
  readonly content: ArrayBuffer;
};

type StagedContent =
  | StagedTileGeometry
  | { readonly kind: "tileset"; readonly document: unknown };

/** Identify oversized tileset JSON without decoding or parsing the document. */
const hasRootProperty = (bytes: Uint8Array, start: number): boolean => {
  const decoder = new TextDecoder();
  let depth = 1;
  let key = true;
  for (let offset = start + 1; offset < bytes.length; offset += 1) {
    const byte = bytes[offset]!;
    if (byte === 0x22) {
      const first = offset;
      while (++offset < bytes.length) {
        if (bytes[offset] === 0x5c) offset += 1;
        else if (bytes[offset] === 0x22) break;
      }
      if (depth === 1 && key && offset - first <= 25) {
        try {
          if (
            JSON.parse(decoder.decode(bytes.subarray(first, offset + 1))) ===
            "root"
          )
            return true;
        } catch {
          return false;
        }
      }
      key = false;
    } else if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
    } else if (byte === 0x7d || byte === 0x5d) {
      if (--depth === 0) break;
    } else if (byte === 0x2c && depth === 1) {
      key = true;
    } else if (byte === 0x3a && depth === 1) {
      key = false;
    }
  }
  return false;
};

const decompressGzip = async (
  content: ArrayBuffer,
  path: string,
  reserveMemory?: (bytes: number) => Promise<void>,
  maximumBytes = MAX_TILESET_CONTENT_BYTES,
): Promise<ArrayBuffer> => {
  if (content.byteLength < 18 || new Uint8Array(content)[2] !== 8) {
    throw new TileDecodeError(path, "profile", "invalid gzip header");
  }
  const outputBytes = new DataView(content).getUint32(
    content.byteLength - 4,
    true,
  );
  if (outputBytes === 0 || outputBytes > maximumBytes) {
    throw new TileDecodeError(
      path,
      "profile",
      "gzip declares an unsupported output size",
    );
  }
  await reserveMemory?.(outputBytes * 2);
  const source = new Uint8Array(content);
  // The inflater can produce output from one queued input before cancellation.
  // Bound each queued input as well as the application-owned output.
  const stride = Math.max(
    1024,
    Math.min(16 * 1024, Math.floor(outputBytes / 1024)),
  );
  let cursor = 0;
  const reader = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (cursor === source.length) {
        controller.close();
      } else {
        const end = Math.min(cursor + stride, source.length);
        controller.enqueue(source.subarray(cursor, end));
        cursor = end;
      }
    },
  })
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > outputBytes) throw new Error("size mismatch");
      chunks.push(chunk.value);
    }
    if (received !== outputBytes) throw new Error("size mismatch");
    const output = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output.buffer;
  } catch {
    await reader.cancel().catch(() => {});
    throw new TileDecodeError(
      path,
      "decode",
      "invalid gzip data or output size",
    );
  } finally {
    reader.releaseLock();
  }
};

export const unpackTilesetDocument = async (
  bytes: ArrayBuffer,
  reserveMemory?: (bytes: number) => Promise<void>,
): Promise<unknown> => {
  const content =
    binaryTileType(new Uint8Array(bytes)) === "gzip"
      ? await decompressGzip(
          bytes,
          "tileset",
          reserveMemory,
          MAX_TILESET_DOCUMENT_BYTES,
        )
      : bytes;
  return parseTilesetDocument(content);
};

export const stageTilesetContent = async (
  bytes: ArrayBuffer,
  path: string,
  reserveMemory?: (bytes: number) => Promise<void>,
): Promise<StagedContent> => {
  if (bytes.byteLength > MAX_TILESET_CONTENT_BYTES) {
    throw new TileDecodeError(
      path,
      "profile",
      "tile content exceeds the byte limit",
    );
  }
  const content =
    binaryTileType(new Uint8Array(bytes)) === "gzip"
      ? await decompressGzip(bytes, path, reserveMemory)
      : bytes;
  const body = new Uint8Array(content);
  const type = binaryTileType(body);
  if (type === "glb") {
    const header = glbHeader(body, path, content.byteLength);
    if (!header) throw new TilesetValidationError(path, "truncated GLB header");
    if (header.version !== 2) {
      throw new TileDecodeError(
        path,
        "profile",
        "only GLB version 2 is supported",
      );
    }
    return { kind: "gltf", content };
  }
  if (type === "b3dm" || type === "cmpt" || type === "pnts")
    return { kind: type, content };
  if (type !== undefined) {
    throw new TileDecodeError(
      path,
      "profile",
      "unsupported tile content type " + type,
    );
  }
  const start = jsonObjectStart(body);
  if (start < 0) {
    throw new TileDecodeError(path, "profile", "unrecognized tile content");
  }
  if (content.byteLength > MAX_TILESET_DOCUMENT_BYTES) {
    if (hasRootProperty(body, start)) {
      throw new TilesetValidationError(
        path,
        "tileset document exceeds the byte limit",
      );
    }
    return { kind: "gltf", content };
  }
  let document: unknown;
  try {
    document = parseTilesetDocument(content);
  } catch {
    throw new TilesetValidationError(path, "tile response is not valid JSON");
  }
  if (typeof document === "object" && document !== null && "root" in document) {
    return { kind: "tileset", document };
  }
  return { kind: "gltf", content };
};

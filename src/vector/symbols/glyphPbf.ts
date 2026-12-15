import {
  ProtobufFormatError,
  WireType,
  createPbfReader,
  expectWire,
  failAt,
  fieldOf,
  readBytes,
  readKey,
  readMessage,
  readSVarint,
  readVarint,
  skipField,
  type PbfReader,
} from "../mvt/pbf";

/** Texels around the distance field. */
export const GLYPH_BORDER = 3;

export const GLYPH_RANGE_SIZE = 256;

export class GlyphFormatError extends Error {
  override name = "GlyphFormatError";
}

/** One em spans 24 pixels. */
export type GlyphMetrics = Readonly<{
  width: number;
  height: number;
  left: number;
  top: number;
  advance: number;
}>;

export type Glyph = Readonly<{
  id: number;
  metrics: GlyphMetrics;
  /** Rows include GLYPH_BORDER along all four edges. */
  bitmap: Uint8Array;
}>;

const readGlyph = (decoder: PbfReader): Glyph => {
  let identifier: number | undefined;
  let imageBitmap: Uint8Array | undefined;
  let pixelWidth = 0;
  let pixelHeight = 0;
  let left = 0;
  let topEdge = 0;
  let advanceWidth = 0;
  while (decoder.pos < decoder.end) {
    const lookupKey = readKey(decoder);
    const fieldNumber = fieldOf(lookupKey);
    if (fieldNumber === 2) {
      expectWire(decoder, lookupKey, WireType.LengthDelimited);
      imageBitmap = readBytes(decoder);
    } else if (fieldNumber >= 1 && fieldNumber <= 7) {
      expectWire(decoder, lookupKey, WireType.Varint);
      if (fieldNumber === 1) identifier = readVarint(decoder);
      else if (fieldNumber === 3) pixelWidth = readVarint(decoder);
      else if (fieldNumber === 4) pixelHeight = readVarint(decoder);
      else if (fieldNumber === 5) left = readSVarint(decoder);
      else if (fieldNumber === 6) topEdge = readSVarint(decoder);
      else advanceWidth = readVarint(decoder);
    } else skipField(decoder, lookupKey);
  }
  if (identifier === undefined) failAt(decoder, "Glyph requires an id");
  if (pixelWidth > 255 || pixelHeight > 255)
    failAt(
      decoder,
      "Glyph " + identifier + " extends beyond the 255-pixel limit",
    );
  const bitmapBytes =
    (pixelWidth + 2 * GLYPH_BORDER) * (pixelHeight + 2 * GLYPH_BORDER);
  if (imageBitmap && imageBitmap.length !== bitmapBytes)
    failAt(
      decoder,
      "Glyph " +
        identifier +
        " bitmap needs " +
        bitmapBytes +
        " bytes but received " +
        imageBitmap.length,
    );
  return {
    id: identifier!,
    metrics: {
      width: pixelWidth,
      height: pixelHeight,
      left,
      top: topEdge,
      advance: advanceWidth,
    },
    bitmap: imageBitmap ? imageBitmap.slice() : new Uint8Array(bitmapBytes),
  };
};

/** Preserve the order of stacks in the message. */
export const parseGlyphPbf = (payload: Uint8Array | ArrayBuffer): Glyph[] => {
  const decoder = createPbfReader(payload);
  const fontGlyphs: Glyph[] = [];
  try {
    while (decoder.pos < decoder.end) {
      const lookupKey = readKey(decoder);
      if (fieldOf(lookupKey) !== 1) {
        skipField(decoder, lookupKey);
        continue;
      }
      expectWire(decoder, lookupKey, WireType.LengthDelimited);
      const stack = readMessage(decoder);
      while (stack.pos < stack.end) {
        const fontKey = readKey(stack);
        if (fieldOf(fontKey) !== 3) {
          skipField(stack, fontKey);
          continue;
        }
        expectWire(stack, fontKey, WireType.LengthDelimited);
        fontGlyphs.push(readGlyph(readMessage(stack)));
      }
    }
  } catch (failure) {
    if (failure instanceof ProtobufFormatError)
      throw new GlyphFormatError(
        "Cannot decode glyph range. " + failure.message,
        {
          cause: failure,
        },
      );
    throw failure;
  }
  return fontGlyphs;
};

export const glyphRange = (charCode: number) =>
  Math.floor(charCode / GLYPH_RANGE_SIZE);

/** Range placeholder value such as 0-255. */
export const glyphRangeName = (interval: number) =>
  interval * GLYPH_RANGE_SIZE +
  "-" +
  (interval * GLYPH_RANGE_SIZE + GLYPH_RANGE_SIZE - 1);

export class ProtobufFormatError extends Error {
  override name = "ProtobufFormatError";
}

export const WireType = {
  Varint: 0,
  Fixed64: 1,
  LengthDelimited: 2,
  Fixed32: 5,
} as const;

export type PbfReader = {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  pos: number;
  /** First byte past this message. */
  readonly end: number;
};

const WORD_BASE = 2 ** 32;
const inputDecoder = new TextDecoder("utf-8");

export const createPbfReader = (data: Uint8Array | ArrayBuffer): PbfReader => {
  // Buffer.subarray would return another Buffer.
  const byteView =
    data instanceof Uint8Array
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
  return {
    bytes: byteView,
    view: new DataView(
      byteView.buffer,
      byteView.byteOffset,
      byteView.byteLength,
    ),
    pos: 0,
    end: byteView.length,
  };
};

export const failAt = (reader: PbfReader, message: string): never => {
  throw new ProtobufFormatError(message + " at byte " + reader.pos);
};

const requireBytes = (reader: PbfReader, count: number) => {
  if (reader.end - reader.pos < count)
    failAt(reader, "Need " + count + " bytes");
};

/** Keep two 32-bit words until the sign is known. */
const readVarintParts = (input: PbfReader) => {
  const { bytes: byteView, end: stop } = input;
  let low = 0;
  let high = 0;
  for (let itemIndex = 0; itemIndex < 10; itemIndex++) {
    if (input.pos >= stop) failAt(input, "Incomplete varint");
    const byte = byteView[input.pos++]!;
    const payload = byte & 0x7f;
    if (itemIndex === 9 && payload > 1)
      failAt(input, "Varint overflows 64 bits");
    if (itemIndex < 4) low |= payload << (7 * itemIndex);
    else if (itemIndex === 4) {
      low |= (payload & 0x0f) << 28;
      high |= payload >> 4;
    } else high |= payload << (7 * itemIndex - 32);
    if (byte < 0x80) return { low, high };
  }
  return failAt(input, "Varint exceeds ten bytes");
};

/** Large uint64 values can lose precision in JavaScript. */
export const readVarint = (input: PbfReader): number => {
  const { bytes: byteView } = input;
  const firstByte = input.pos < input.end ? byteView[input.pos]! : 0x80;
  if (firstByte < 0x80) {
    input.pos += 1;
    return firstByte;
  }
  const { low, high } = readVarintParts(input);
  return (high >>> 0) * WORD_BASE + (low >>> 0);
};

export const readInt64 = (input: PbfReader): number => {
  const { low, high } = readVarintParts(input);
  return high * WORD_BASE + (low >>> 0);
};

export const readSVarint = (input: PbfReader): number => {
  const firstByte = input.pos < input.end ? input.bytes[input.pos]! : 0x80;
  if (firstByte < 0x80) {
    input.pos++;
    return (firstByte >>> 1) ^ -(firstByte & 1);
  }
  // Zigzag stores the sign in the bit most vulnerable to rounding.
  const { low, high } = readVarintParts(input);
  const magnitude = (high >>> 0) * (WORD_BASE / 2) + (low >>> 1);
  return low & 1 ? -magnitude - 1 : magnitude;
};

export const readFloat = (input: PbfReader): number => {
  requireBytes(input, 4);
  const inputValue = input.view.getFloat32(input.pos, true);
  input.pos += 4;
  return inputValue;
};

export const readDouble = (input: PbfReader): number => {
  requireBytes(input, 8);
  const inputValue = input.view.getFloat64(input.pos, true);
  input.pos += 8;
  return inputValue;
};

export const readLengthEnd = (input: PbfReader): number => {
  const dataLength = readVarint(input);
  if (dataLength > input.end - input.pos)
    failAt(input, "Length " + dataLength + " exceeds the message boundary");
  return input.pos + dataLength;
};

/** A view into the original buffer. */
export const readBytes = (input: PbfReader): Uint8Array => {
  const stop = readLengthEnd(input);
  const byteView = input.bytes.subarray(input.pos, stop);
  input.pos = stop;
  return byteView;
};

export const readString = (input: PbfReader): string =>
  inputDecoder.decode(readBytes(input));

export const readMessage = (input: PbfReader): PbfReader => {
  const stop = readLengthEnd(input);
  const detail = { ...input, end: stop };
  input.pos = stop;
  return detail;
};

/** Bits 0 to 2 encode the wire type. Group fields fail validation. */
export const readKey = (input: PbfReader): number => {
  const lookupKey = readVarint(input);
  const wire = lookupKey & 7;
  if (
    wire !== WireType.Varint &&
    wire !== WireType.Fixed64 &&
    wire !== WireType.LengthDelimited &&
    wire !== WireType.Fixed32
  )
    failAt(input, "Invalid wire type " + wire);
  if (lookupKey < 8) failAt(input, "Field numbers start at 1");
  return lookupKey;
};

export const fieldOf = (lookupKey: number) => Math.floor(lookupKey / 8);

export const skipField = (reader: PbfReader, lookupKey: number) => {
  switch (lookupKey & 7) {
    case WireType.Varint:
      readVarint(reader);
      return;
    case WireType.Fixed64:
      requireBytes(reader, 8);
      reader.pos += 8;
      return;
    case WireType.LengthDelimited:
      reader.pos = readLengthEnd(reader);
      return;
    case WireType.Fixed32:
      requireBytes(reader, 4);
      reader.pos += 4;
      return;
  }
};

export const expectWire = (
  reader: PbfReader,
  lookupKey: number,
  wire: number,
) => {
  if ((lookupKey & 7) !== wire)
    failAt(
      reader,
      "Field " +
        fieldOf(lookupKey) +
        " expected wire type " +
        wire +
        " but received " +
        (lookupKey & 7),
    );
};

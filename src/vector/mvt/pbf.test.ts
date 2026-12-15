import { PbfWriter } from "pbf";
import { describe, expect, it } from "vitest";

import {
  ProtobufFormatError,
  createPbfReader,
  readDouble,
  readFloat,
  readInt64,
  readSVarint,
  readString,
  readVarint,
} from "./pbf";

const encode = (write: (writer: PbfWriter) => void) => {
  const sink = new PbfWriter();
  write(sink);
  return createPbfReader(sink.finish());
};

describe("protocol buffer decoding", () => {
  it("reads unsigned integers up to Number.MAX_SAFE_INTEGER", () => {
    for (const sample of [
      0,
      1,
      127,
      128,
      300,
      2 ** 31,
      2 ** 32 + 5,
      2 ** 53 - 1,
    ])
      expect(readVarint(encode((w) => w.writeVarint(sample)))).toBe(sample);
  });

  it("reads negative int64 from ten bytes", () => {
    for (const sample of [
      -1,
      -2,
      -300,
      -(2 ** 31),
      -(2 ** 40) - 3,
      -(2 ** 53) + 1,
    ]) {
      const reader = encode((w) => w.writeVarint(sample));
      expect(reader.end).toBe(10);
      expect(readInt64(reader)).toBe(sample);
    }
  });

  it("reads positive and negative zigzag integers", () => {
    for (const sample of [0, -1, 1, -64, 64, -(2 ** 40), 2 ** 40])
      expect(readSVarint(encode((w) => w.writeSVarint(sample)))).toBe(sample);
  });

  it("retains the zigzag sign beyond safe integer precision", () => {
    const bytes = Uint8Array.of(0x81, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10);
    expect(readSVarint(createPbfReader(bytes))).toBe(-(2 ** 52) - 1);
  });

  it("rejects more than 64 significant bits", () => {
    const bytes = new Uint8Array(10).fill(0x80);
    bytes[9] = 2;
    expect(() => readVarint(createPbfReader(bytes))).toThrow(
      ProtobufFormatError,
    );
  });

  it("reads single and double precision floats", () => {
    const decoder = encode((w) => {
      w.writeFloat(0.25);
      w.writeDouble(-1e-300);
    });
    expect(readFloat(decoder)).toBe(0.25);
    expect(readDouble(decoder)).toBe(-1e-300);
    expect(decoder.pos).toBe(decoder.end);
  });

  it("reads UTF-8 strings", () => {
    expect(readString(encode((w) => w.writeString("Жк 東 😀")))).toBe(
      "Жк 東 😀",
    );
  });

  it("detects incomplete fields", () => {
    const decoder = createPbfReader(new Uint8Array([0x80, 0x80]));
    expect(() => readVarint(decoder)).toThrow(ProtobufFormatError);
    expect(() => readDouble(createPbfReader(new Uint8Array(7)))).toThrow(
      ProtobufFormatError,
    );
    expect(() => readString(createPbfReader(new Uint8Array([5, 65])))).toThrow(
      "exceeds the message boundary",
    );
  });
});

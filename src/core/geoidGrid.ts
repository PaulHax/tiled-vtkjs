export type GeoidGrid = {
  /** Inclusive bounds on geoid undulation in meters. */
  readonly minimumOffset: number;
  readonly maximumOffset: number;
  /** Add this undulation to an orthometric height to get ellipsoidal height. */
  offsetAt(longitude: number, latitude: number): number | undefined;
};

const whitespace = (byte: number | undefined) =>
  byte === 32 || (byte !== undefined && byte >= 9 && byte <= 13);

const mix = (a: number, b: number, fraction: number) => a + fraction * (b - a);

/** Decode a GeographicLib 16-bit binary PGM covering the world. */
export const decodeGeoidGrid = (buffer: ArrayBuffer): GeoidGrid => {
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder();
  const metadata = new Map<string, number>();
  let cursor = 0;
  const token = () => {
    while (cursor < bytes.length) {
      if (whitespace(bytes[cursor])) {
        cursor += 1;
      } else if (bytes[cursor] === 35) {
        const start = ++cursor;
        while (
          cursor < bytes.length &&
          bytes[cursor] !== 10 &&
          bytes[cursor] !== 13
        )
          cursor += 1;
        const comment = decoder.decode(bytes.subarray(start, cursor)).trim();
        const field = /^(Offset|Scale)\s+(\S+)$/.exec(comment);
        if (field) metadata.set(field[1]!, Number(field[2]));
      } else {
        break;
      }
    }
    const start = cursor;
    while (cursor < bytes.length && !whitespace(bytes[cursor])) cursor += 1;
    return decoder.decode(bytes.subarray(start, cursor));
  };

  const integer = () => {
    const value = token();
    return /^\d+$/.test(value) ? Number(value) : NaN;
  };
  if (token() !== "P5") throw new Error("Geoid grid must be a binary PGM");
  const width = integer();
  const height = integer();
  const maximum = integer();
  const rasterStart = bytes.length - width * height * 2;
  const offset = metadata.get("Offset");
  const scale = metadata.get("Scale");
  const separator =
    (cursor + 1 === rasterStart && whitespace(bytes[cursor])) ||
    (cursor + 2 === rasterStart &&
      bytes[cursor] === 13 &&
      bytes[cursor + 1] === 10);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 2 ||
    height < 2 ||
    maximum !== 65535 ||
    !separator ||
    offset === undefined ||
    !Number.isFinite(offset) ||
    scale === undefined ||
    !Number.isFinite(scale) ||
    scale <= 0 ||
    !Number.isFinite(offset + scale * maximum)
  ) {
    throw new Error(
      "Invalid dimensions, scale, offset, or raster length in geoid grid",
    );
  }
  const pixels = new DataView(buffer, rasterStart);
  const pixel = (x: number, y: number) => pixels.getUint16((y * width + x) * 2);
  let low = 65535;
  let high = 0;
  for (let i = 0; i < pixels.byteLength; i += 2) {
    const value = pixels.getUint16(i);
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return {
    minimumOffset: offset + scale * low,
    maximumOffset: offset + scale * high,
    offsetAt(longitude, latitude) {
      if (
        !Number.isFinite(longitude) ||
        !Number.isFinite(latitude) ||
        Math.abs(latitude) > Math.PI / 2
      )
        return undefined;
      const turns = longitude / (2 * Math.PI);
      const x = (turns - Math.floor(turns)) * width;
      const y = (0.5 - latitude / Math.PI) * (height - 1);
      const previousColumn = Math.floor(x) % width;
      const nextColumn = (previousColumn + 1) % width;
      const previousRow = Math.floor(y);
      const nextRow = Math.min(previousRow + 1, height - 1);
      const fractionX = x - Math.floor(x);
      const top = mix(
        pixel(previousColumn, previousRow),
        pixel(nextColumn, previousRow),
        fractionX,
      );
      const bottom = mix(
        pixel(previousColumn, nextRow),
        pixel(nextColumn, nextRow),
        fractionX,
      );
      return offset + scale * mix(top, bottom, y - previousRow);
    },
  };
};

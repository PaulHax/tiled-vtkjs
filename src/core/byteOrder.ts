// Direct typed-array views must match the byte order of glTF and GPU buffers.
export const LITTLE_ENDIAN =
  new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

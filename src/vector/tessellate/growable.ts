export const clampInt16 = (item: number) =>
  Math.max(-32768, Math.min(32767, item));

export const growableBytes = (initialBytes: number) => {
  let storage = new ArrayBuffer(Math.max(16, initialBytes));
  let payload = new DataView(storage);
  let spanLength = 0;
  return {
    /** Return the destination and byte offset for the next write. */
    reserve(byteView: number): {
      readonly data: DataView;
      readonly offset: number;
    } {
      if (spanLength + byteView > storage.byteLength) {
        const expanded = new ArrayBuffer(
          Math.max(storage.byteLength * 2, spanLength + byteView),
        );
        new Uint8Array(expanded).set(new Uint8Array(storage, 0, spanLength));
        storage = expanded;
        payload = new DataView(storage);
      }
      const cursor = spanLength;
      spanLength += byteView;
      return { data: payload, offset: cursor };
    },
    get byteLength() {
      return spanLength;
    },
    /** Detach a copy of the used prefix. */
    finish(): ArrayBuffer {
      return storage.slice(0, spanLength);
    },
  };
};

export type GrowableUint32 = ReturnType<typeof growableUint32>;

export const growableUint32 = (initialLength: number) => {
  let items = new Uint32Array(Math.max(16, initialLength));
  let spanLength = 0;
  const reserve = (extra: number) => {
    if (spanLength + extra <= items.length) return;
    const expanded = new Uint32Array(
      Math.max(items.length * 2, spanLength + extra),
    );
    expanded.set(items.subarray(0, spanLength));
    items = expanded;
  };
  return {
    push3(first: number, second: number, third: number) {
      reserve(3);
      items[spanLength++] = first;
      items[spanLength++] = second;
      items[spanLength++] = third;
    },
    get length() {
      return spanLength;
    },
    finish(): Uint32Array<ArrayBuffer> {
      return items.slice(0, spanLength);
    },
  };
};

export const growableInt16 = (initialLength: number) => {
  let items = new Int16Array(Math.max(16, initialLength));
  let spanLength = 0;
  const reserve = (extra: number) => {
    if (spanLength + extra <= items.length) return;
    const expanded = new Int16Array(
      Math.max(items.length * 2, spanLength + extra),
    );
    expanded.set(items.subarray(0, spanLength));
    items = expanded;
  };
  return {
    append(values: readonly number[]) {
      reserve(values.length);
      items.set(values, spanLength);
      spanLength += values.length;
    },
    get length() {
      return spanLength;
    },
    finish(): Int16Array<ArrayBuffer> {
      return items.slice(0, spanLength);
    },
  };
};

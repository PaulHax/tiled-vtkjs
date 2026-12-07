/**
 * Byte-capped residency for tile content.
 *
 * Entries carry the last frame they were used in. `trim` evicts only entries
 * not used in the given frame, deepest first and then least recently used, so
 * a coarse ancestor outlives the detail beneath it and can stand in when the
 * camera returns. The cap is soft for used content: what the current frame
 * uses stays resident and the excess is reported instead.
 */

export type TileCacheOptions = {
  readonly maxBytes: number;
  readonly onEvict?: (id: string) => void;
};

export type TileCache = {
  add(
    id: string,
    bytes: number,
    depth: number,
    frame: number,
    onEvict?: () => void,
    member?: string,
  ): void;
  clear(): void;
  has(id: string): boolean;
  remove(id: string): boolean;
  markUsed(id: string, frame: number): void;
  /** Evict unused entries until within the cap; returns the count evicted. */
  trim(frame: number): number;
  /** New content would not fit without evicting used content. */
  isFull(): boolean;
  setMaxBytes(bytes: number): void;
  bytesByMember(): Readonly<Record<string, number>>;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly size: number;
  readonly evictions: number;
};

type Entry = {
  readonly id: string;
  bytes: number;
  readonly depth: number;
  readonly onEvict?: () => void;
  readonly member?: string;
  usedFrame: number;
};

const evictionOrder = (a: Entry, b: Entry): number =>
  b.depth - a.depth ||
  a.usedFrame - b.usedFrame ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const createTileCache = (options: TileCacheOptions): TileCache => {
  let maxBytes = options.maxBytes;
  if (!(maxBytes >= 0)) throw new RangeError("maxBytes must be >= 0");
  const entries = new Map<string, Entry>();
  const candidates: Entry[] = [];
  let bytes = 0;
  let evictions = 0;

  const drop = (entry: Entry): void => {
    entries.delete(entry.id);
    bytes -= entry.bytes;
  };

  const cache: TileCache = {
    add(id, size, depth, frame, onEvict, member) {
      const existing = entries.get(id);
      if (existing) {
        existing.usedFrame = frame;
        bytes += size - existing.bytes;
        existing.bytes = size;
        return;
      }
      entries.set(id, {
        id,
        bytes: size,
        depth,
        usedFrame: frame,
        onEvict,
        member,
      });
      bytes += size;
    },
    clear() {
      for (const entry of entries.values()) {
        drop(entry);
        entry.onEvict?.();
      }
    },
    has: (id) => entries.has(id),
    remove(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      drop(entry);
      return true;
    },
    markUsed(id, frame) {
      const entry = entries.get(id);
      if (entry) entry.usedFrame = frame;
    },
    trim(frame) {
      if (bytes <= maxBytes) return 0;
      let count = 0;
      for (const entry of entries.values())
        if (entry.usedFrame !== frame) candidates[count++] = entry;
      candidates.length = count;
      candidates.sort(evictionOrder);
      let evicted = 0;
      for (let i = 0; i < count && bytes > maxBytes; i += 1) {
        const entry = candidates[i]!;
        drop(entry);
        evicted += 1;
        entry.onEvict?.();
        options.onEvict?.(entry.id);
      }
      candidates.length = 0;
      evictions += evicted;
      return evicted;
    },
    isFull: () => bytes >= maxBytes,
    bytesByMember() {
      const charges = new Map<string, number>();
      for (const { member, bytes } of entries.values()) {
        if (member !== undefined)
          charges.set(member, (charges.get(member) ?? 0) + bytes);
      }
      return Object.fromEntries(charges);
    },
    get bytes() {
      return bytes;
    },
    get maxBytes() {
      return maxBytes;
    },
    setMaxBytes(next) {
      if (!(next >= 0)) throw new RangeError("maxBytes must be >= 0");
      maxBytes = next;
    },
    get size() {
      return entries.size;
    },
    get evictions() {
      return evictions;
    },
  };
  return cache;
};

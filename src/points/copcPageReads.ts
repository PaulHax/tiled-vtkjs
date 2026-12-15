import type { RangeGetter } from "./copcTileSource";

// At 40 Mbit/s, bridging a 16 KiB gap costs ~3 ms. Limit each combined
// read to ~50 ms of transfer.
const MAX_GAP = 16 * 1024;
const MAX_SPAN = 256 * 1024;
const CACHE_BYTES = 1024 * 1024;

type PageInterval = { readonly begin: number; readonly end: number };

type Interval = PageInterval & {
  readonly bytes: Promise<Uint8Array>;
  readonly controller: AbortController;
  readers: number;
  settled: boolean;
};

type HierarchyRequests = {
  readonly register: (page: PageInterval) => void;
  readonly read: RangeGetter;
};

const lowerBound = (sorted: readonly PageInterval[], begin: number) => {
  let lower = 0;
  let upper = sorted.length;
  while (lower < upper) {
    const mid = (lower + upper) >> 1;
    if (sorted[mid]!.begin < begin) lower = mid + 1;
    else upper = mid;
  }
  return lower;
};

/** Share reads across nearby hierarchy pages, including in-flight requests. */
export const createHierarchyPageReads = (
  readValue: RangeGetter,
): HierarchyRequests => {
  const pages: PageInterval[] = [];
  let spans: Interval[] = [];

  const covering = ({ begin, end }: PageInterval) =>
    spans.find((span) => span.begin <= begin && end <= span.end);

  const expand = ({ begin, end }: PageInterval): PageInterval => {
    const index = lowerBound(pages, begin);
    for (let i = index; i < pages.length; i++) {
      const page = pages[i]!;
      if (page.end <= end) continue;
      if (page.begin - end > MAX_GAP || page.end - begin > MAX_SPAN) break;
      if (!covering(page)) end = page.end;
    }
    for (let i = index - 1; i >= 0; i--) {
      const page = pages[i]!;
      if (begin - page.end > MAX_GAP || end - page.begin > MAX_SPAN) break;
      if (!covering(page)) begin = page.begin;
    }
    return { begin, end };
  };

  const discard = (entry: Interval) => {
    spans = spans.filter((span) => span !== entry);
  };

  const trimCache = () => {
    let remaining = CACHE_BYTES;
    spans = spans.filter((span) => {
      if (!span.settled) return true;
      remaining -= span.end - span.begin;
      return remaining >= 0;
    });
  };

  const start = ({ begin, end: stop }: PageInterval): Interval => {
    const abortController = new AbortController();
    const byteView = readValue(begin, stop, abortController.signal);
    const item: Interval = {
      begin,
      end: stop,
      bytes: byteView,
      controller: abortController,
      readers: 0,
      settled: false,
    };
    spans.unshift(item);
    byteView.then(
      () => {
        item.settled = true;
        trimCache();
      },
      () => discard(item),
    );
    return item;
  };

  const wait = (entry: Interval, signal?: AbortSignal) =>
    new Promise<Uint8Array>((fulfill, fail) => {
      entry.readers++;
      // A cancelled reader still receives the shared promise's settlement.
      let listening = true;
      const detach = () => {
        if (!listening) return;
        listening = false;
        signal?.removeEventListener("abort", abortRequest);
        entry.readers--;
      };
      const abortRequest = () => {
        detach();
        fail(signal!.reason);
        if (entry.readers || entry.settled) return;
        discard(entry);
        entry.controller.abort(signal!.reason);
      };
      signal?.addEventListener("abort", abortRequest, { once: true });
      entry.bytes.then(fulfill, fail).then(detach);
    });

  return {
    register(page) {
      const at = lowerBound(pages, page.begin);
      if (pages[at]?.begin !== page.begin) pages.splice(at, 0, page);
    },
    async read(begin, stop, abortSignal) {
      abortSignal?.throwIfAborted();
      const range = { begin, end: stop };
      const entry = covering(range) ?? start(expand(range));
      const byteView = await wait(entry, abortSignal);
      return byteView.subarray(begin - entry.begin, stop - entry.begin);
    },
  };
};

import {
  exhaustedTileRequest,
  TILE_REQUEST_ATTEMPTS,
  TILE_REQUEST_TIMEOUT_MS,
  TileAttemptsExhausted,
  tileRetryDelayMs,
} from "../retryPolicy";
import { retryTileResponse, TileTransportError } from "../tileResponse";

export type RequestLane = "network" | "decode" | "sort";

export type RequestJob<T> = {
  readonly lane: RequestLane;
  readonly priority: () => number;
  readonly cancelWhenUnused?: boolean;
  readonly canStart?: () => boolean;
  readonly run: (signal: AbortSignal) => Promise<T>;
  readonly origin?: string;
  readonly protocol?: string;
};

export type RequestTicket<T> = {
  readonly result: Promise<T>;
  cancel(): void;
};

type QueueConfig = Readonly<{
  networkSlots?: number;
  decodeSlots: number;
  sortSlots?: number;
  timeoutMs?: number;
  unwantedGraceMs?: number;
  now?: () => number;
}>;

type RequestState = "queued" | "running" | "settled";
type Entry<T = unknown> = {
  readonly job: RequestJob<T>;
  readonly continuation: boolean;
  readonly complete: (value: unknown) => void;
  readonly fail: (error: unknown) => void;
  state: RequestState;
  controller: AbortController | null;
  startedAt: number;
  unwantedAt: number | null;
  wakeAt: number;
  failures: number;
  sampledPriority: number;
};

class RequestTimeoutError extends TileTransportError {
  constructor() {
    super("The streaming request timed out");
    this.name = "RequestTimeoutError";
  }
}

const canceled = () =>
  new DOMException("Streaming request canceled", "AbortError");
const HTTP1_CONNECTION_LIMIT = 6;
const http1 = /^http\/1(?:\.[01])?$/i;

export const createRequestQueue = (options: QueueConfig) => {
  const limits = {
    network: options.networkSlots ?? 16,
    decode: options.decodeSlots,
    sort: options.sortSlots ?? 1,
  };
  for (const limit of Object.values(limits)) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError(
        "Request lane slot counts must be positive integers",
      );
  }
  const timeoutMs = options.timeoutMs ?? TILE_REQUEST_TIMEOUT_MS;
  const grace = options.unwantedGraceMs ?? 1000;
  const now = options.now ?? (() => performance.now());
  const jobs = new Set<Entry>();
  const slots = { network: 0, decode: 0, sort: 0 };
  const originCounts = new Map<string, number>();
  const http1Origins = new Set<string>();
  let wake: ReturnType<typeof setTimeout> | undefined;
  let scheduled = false;
  let closed = false;
  let networkMs = 0;

  const originOf = (entry: Entry) =>
    entry.job.lane === "network" ? entry.job.origin : undefined;

  const release = (entry: Entry) => {
    slots[entry.job.lane] -= 1;
    const origin = originOf(entry);
    if (origin) {
      const count = (originCounts.get(origin) ?? 1) - 1;
      if (count) originCounts.set(origin, count);
      else originCounts.delete(origin);
    }
    entry.controller = null;
  };

  const schedule = () => {
    if (scheduled || closed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      pump();
    });
  };

  const reject = (entry: Entry, error: unknown) => {
    if (entry.state === "settled") return;
    if (entry.state === "running") {
      entry.controller?.abort(error);
      release(entry);
    }
    entry.state = "settled";
    jobs.delete(entry);
    entry.fail(error);
  };

  const failure = (entry: Entry, error: unknown) => {
    if (entry.state !== "running") return;
    release(entry);
    entry.state = "queued";
    const retry = entry.job.lane === "network" && retryTileResponse(error);
    if (
      (retry || error instanceof TileAttemptsExhausted) &&
      entry.job.priority() < 0
    ) {
      reject(entry, canceled());
    } else if (retry && ++entry.failures < TILE_REQUEST_ATTEMPTS) {
      entry.wakeAt = now() + tileRetryDelayMs(entry.failures);
    } else {
      reject(entry, retry ? exhaustedTileRequest(error) : error);
    }
    schedule();
  };

  const start = (entry: Entry, time: number) => {
    const controller = new AbortController();
    entry.controller = controller;
    entry.state = "running";
    entry.startedAt = time;
    entry.unwantedAt = null;
    slots[entry.job.lane] += 1;
    const origin = originOf(entry);
    if (origin) originCounts.set(origin, (originCounts.get(origin) ?? 0) + 1);
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return entry.job.run(controller.signal);
      })
      .then(
        (value) => {
          if (entry.controller !== controller) return;
          if (entry.job.lane === "network") {
            const elapsed = now() - entry.startedAt;
            networkMs = networkMs
              ? 0.875 * networkMs + 0.125 * elapsed
              : elapsed;
          }
          release(entry);
          entry.state = "settled";
          jobs.delete(entry);
          entry.complete(value);
          schedule();
        },
        (error: unknown) => {
          if (entry.controller === controller) failure(entry, error);
        },
      );
  };

  const pump = () => {
    if (closed) return;
    if (wake !== undefined) clearTimeout(wake);
    wake = undefined;
    const time = now();
    const candidates: Entry[] = [];
    let nextWake = Infinity;
    for (const entry of jobs) {
      entry.sampledPriority = entry.job.priority();
      const wanted = entry.sampledPriority >= 0;
      if (
        entry.state === "queued" &&
        !wanted &&
        (!entry.continuation || entry.failures > 0)
      ) {
        reject(entry, canceled());
        continue;
      }
      if (wanted) entry.unwantedAt = null;
      else entry.unwantedAt ??= time;
      const unwantedDeadline =
        (entry.unwantedAt ?? Infinity) +
        (entry.job.cancelWhenUnused ? 0 : grace);
      if (unwantedDeadline <= time) {
        reject(entry, canceled());
        continue;
      }
      if (entry.state === "queued") {
        if (entry.wakeAt > time) nextWake = Math.min(nextWake, entry.wakeAt);
        else if (wanted) candidates.push(entry);
        nextWake = Math.min(nextWake, unwantedDeadline);
        continue;
      }
      if (entry.state !== "running") continue;
      const expires =
        entry.job.lane === "network" ? entry.startedAt + timeoutMs : Infinity;
      if (expires <= time) {
        const error = new RequestTimeoutError();
        entry.controller?.abort(error);
        failure(entry, error);
        continue;
      }
      nextWake = Math.min(nextWake, expires, unwantedDeadline);
    }

    candidates.sort((a, b) => b.sampledPriority - a.sampledPriority);
    for (const item of candidates) {
      const { lane, protocol } = item.job;
      if (item.state !== "queued" || slots[lane] >= limits[lane]) continue;
      if (item.job.canStart && !item.job.canStart()) continue;
      const baseOrigin = originOf(item);
      if (
        baseOrigin &&
        (originCounts.get(baseOrigin) ?? 0) >= HTTP1_CONNECTION_LIMIT &&
        (http1Origins.has(baseOrigin) || http1.test(protocol ?? ""))
      )
        continue;
      start(item, time);
      if (lane === "network") nextWake = Math.min(nextWake, time + timeoutMs);
      if (item.job.canStart) {
        // Let this job claim its worker before another admission checks capacity.
        schedule();
        break;
      }
    }
    if (Number.isFinite(nextWake))
      wake = setTimeout(pump, Math.max(0, nextWake - time));
  };

  const enqueue = <T>(
    job: RequestJob<T>,
    previous?: { readonly unwantedAt: number | null },
  ) => {
    let entry!: Entry;
    const result = new Promise<T>((resolve, fail) => {
      entry = {
        job,
        continuation: previous !== undefined,
        complete: (value) => resolve(value as T),
        fail,
        state: "queued",
        controller: null,
        wakeAt: 0,
        startedAt: 0,
        unwantedAt: previous?.unwantedAt ?? null,
        failures: 0,
        sampledPriority: -1,
      };
      if (closed) reject(entry, canceled());
      else {
        jobs.add(entry);
        schedule();
      }
    });
    return {
      result,
      get unwantedAt() {
        return entry.unwantedAt;
      },
      cancel() {
        reject(entry, canceled());
        schedule();
      },
    };
  };

  return {
    enqueue,
    pump,
    networkMs: () => networkMs,
    /** Remember HTTP/1.x origins for subsequent scheduling passes. */
    noteProtocol(origin: string, requestUrl: string) {
      const timings = performance
        .getEntriesByName(requestUrl, "resource")
        .at(-1) as PerformanceResourceTiming | undefined;
      if (timings && http1.test(timings.nextHopProtocol))
        http1Origins.add(origin);
    },
    stats: () => ({ active: { ...slots }, pending: jobs.size }),
    dispose() {
      if (closed) return;
      closed = true;
      if (wake !== undefined) clearTimeout(wake);
      for (const entry of jobs) reject(entry, canceled());
    },
  };
};

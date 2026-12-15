import { loadStages, type LoadStage } from "./loadStages";
import type { RequestTicket } from "./requestQueue";
import type { ResourcePipeline } from "./resourcePipeline";

export type TileDemand = { readonly depth: number; readonly priority: number };

let nextOwner = 0;

export const createTileData = <T>(options: {
  readonly resources: ResourcePipeline;
  readonly stage: (key: string) => LoadStage<T>;
  readonly byteLength: (value: T) => number;
  readonly member?: string | ((value: T) => string);
  readonly change: () => void;
  readonly onError?: (error: unknown, key: string) => void;
  readonly validate?: (value: T, key: string) => Error | undefined;
  readonly onPublish?: (value: T, key: string) => void;
  readonly onEvict?: (value: T, key: string) => void;
}) => {
  const { cache, requests } = options.resources;
  const prefix = (nextOwner++).toString(36) + ":";
  const records = new Map<string, T>();
  const loading = new Map<string, RequestTicket<T>>();
  const failed = new Set<string>();
  let demand: ReadonlyMap<string, TileDemand> = new Map();
  let disposed = false;

  const use = (key: string) =>
    cache.markUsed(prefix + key, options.resources.frame);
  const evict = (key: string) => {
    const value = records.get(key);
    records.delete(key);
    if (value !== undefined) options.onEvict?.(value, key);
  };
  const fail = (error: unknown, key: string) => {
    if (!(error instanceof Error) || error.name !== "AbortError") {
      failed.add(key);
      options.onError?.(error, key);
    }
    options.change();
  };
  return {
    get: (key: string) => records.get(key),
    use,
    /** Protect these entries from eviction in the calling frame. */
    retainer(propertyNames: readonly string[]) {
      const ids = propertyNames.map((lookupKey) => prefix + lookupKey);
      return () => {
        const { frame } = options.resources;
        for (const id of ids) cache.markUsed(id, frame);
      };
    },
    state(key: string) {
      if (records.has(key)) return "ready" as const;
      if (failed.has(key)) return "failed" as const;
      return loading.has(key) ? ("loading" as const) : ("unloaded" as const);
    },
    update(
      next: ReadonlyMap<string, TileDemand>,
      refresh?: ReadonlyMap<string, LoadStage<T>>,
    ) {
      demand = next;
      for (const [key, { depth }] of demand) {
        use(key);
        if (loading.has(key) || failed.has(key)) continue;
        const replacement = refresh?.get(key);
        if (records.has(key) && !replacement) continue;
        const ticket = loadStages(
          requests,
          replacement ?? options.stage(key),
          () => demand.get(key)?.priority ?? -1,
        );
        loading.set(key, ticket);
        void ticket.result.then(
          (value) => {
            if (disposed || loading.get(key) !== ticket) return;
            loading.delete(key);
            const error = options.validate?.(value, key);
            if (error) {
              fail(error, key);
              return;
            }
            records.set(key, value);
            cache.add(
              prefix + key,
              options.byteLength(value),
              depth,
              options.resources.frame,
              () => {
                evict(key);
                options.change();
              },
              typeof options.member === "function"
                ? options.member(value)
                : options.member,
            );
            options.onPublish?.(value, key);
            options.change();
          },
          (error: unknown) => {
            if (disposed || loading.get(key) !== ticket) return;
            loading.delete(key);
            fail(error, key);
          },
        );
      }
    },
    values: () => records.values(),
    retryFailed(key: string) {
      return failed.delete(key);
    },
    remove(key: string) {
      const ticket = loading.get(key);
      loading.delete(key);
      ticket?.cancel();
      failed.delete(key);
      evict(key);
      cache.remove(prefix + key);
    },
    pendingFor(prefix: string) {
      let count = 0;
      for (const key of loading.keys())
        if (key.startsWith(prefix) && demand.has(key)) count += 1;
      return count;
    },
    get pending() {
      let count = 0;
      for (const key of loading.keys()) if (demand.has(key)) count += 1;
      return count;
    },
    dispose() {
      disposed = true;
      for (const ticket of loading.values()) ticket.cancel();
      for (const key of records.keys()) cache.remove(prefix + key);
      loading.clear();
      records.clear();
      failed.clear();
    },
  };
};

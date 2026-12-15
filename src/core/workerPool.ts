export type WorkerReply<Value> =
  | { readonly id: number; readonly value: Value }
  | { readonly id: number; readonly error: string };

type PendingRequest<Value> = {
  resolve(value: Value): void;
  reject(error: unknown): void;
  detach(): void;
};

type PoolOptions = {
  spawn(): Worker;
  concurrency: number;
  stopped: string;
  closed: string;
  cancel?(worker: Worker, id: number): void;
};

export const createWorkerPool = <Value>(options: PoolOptions) => {
  type WorkerSlot = {
    worker: Worker;
    pending: Map<number, PendingRequest<Value>>;
  };
  const workers = new Set<WorkerSlot>();
  let nextId = 0;
  let closed = false;

  const takeRequest = (slot: WorkerSlot, id: number) => {
    const request = slot.pending.get(id);
    if (!request) return;
    slot.pending.delete(id);
    request.detach();
    return request;
  };

  const retire = (slot: WorkerSlot, error: Error) => {
    if (!workers.delete(slot)) return;
    const { worker, pending } = slot;
    worker.terminate();
    for (const request of pending.values()) {
      request.detach();
      request.reject(error);
    }
    pending.clear();
  };

  const acquireWorker = () => {
    if (closed) throw new DOMException(options.closed, "AbortError");
    let leastBusy: WorkerSlot | undefined;
    for (const slot of workers) {
      if (!slot.pending.size) return slot;
      if (!leastBusy || slot.pending.size < leastBusy.pending.size)
        leastBusy = slot;
    }
    if (leastBusy && workers.size >= options.concurrency) return leastBusy;

    const worker = options.spawn();
    const pending = new Map<number, PendingRequest<Value>>();
    const slot = { worker, pending };
    workers.add(slot);
    worker.addEventListener(
      "message",
      ({ data }: MessageEvent<WorkerReply<Value>>) => {
        const request = takeRequest(slot, data.id);
        if (!request) return;
        if ("error" in data) request.reject(new Error(data.error));
        else request.resolve(data.value);
      },
    );
    worker.addEventListener("error", ({ message }) =>
      retire(slot, new Error(message || options.stopped)),
    );
    worker.addEventListener("messageerror", () =>
      retire(slot, new Error(options.stopped)),
    );
    return slot;
  };

  return {
    warmUp: (message: unknown) => acquireWorker().worker.postMessage(message),
    run(signal: AbortSignal, post: (worker: Worker, id: number) => void) {
      return new Promise<Value>((resolve, reject) => {
        signal.throwIfAborted();
        const slot = acquireWorker();
        signal.throwIfAborted();
        const id = nextId++;
        const abort = () => {
          const request = takeRequest(slot, id);
          if (!request) return;
          request.reject(signal.reason);
          options.cancel?.(slot.worker, id);
        };
        const detach = () => signal.removeEventListener("abort", abort);
        slot.pending.set(id, { resolve, reject, detach });
        signal.addEventListener("abort", abort, { once: true });
        try {
          post(slot.worker, id);
        } catch (error) {
          takeRequest(slot, id)?.reject(error);
        }
      });
    },
    pending() {
      let count = 0;
      for (const slot of workers) count += slot.pending.size;
      return count;
    },
    dispose() {
      closed = true;
      for (const slot of workers)
        retire(slot, new DOMException(options.closed, "AbortError"));
    },
  };
};

import { expect, it } from "vitest";

import { createWorkerPool } from "./workerPool";

it("terminates a failed worker only once", () => {
  const terminated: number[] = [];
  const workers: Worker[] = [];
  const pool = createWorkerPool({
    concurrency: 1,
    closed: "Pool disposed",
    stopped: "Worker exited",
    spawn: () => {
      const id = workers.length;
      const worker = new EventTarget() as Worker;
      worker.postMessage = () => {};
      worker.terminate = () => terminated.push(id);
      workers.push(worker);
      return worker;
    },
  });

  pool.warmUp(null);
  const first = workers[0]!;
  first.dispatchEvent(new Event("error"));
  pool.warmUp(null);
  first.dispatchEvent(new Event("error"));
  pool.dispose();

  expect(terminated).toEqual([0, 1]);
});

it("rejects all pending jobs when a message fails and starts a fresh worker", async () => {
  const pool = createWorkerPool<string>({
    concurrency: 1,
    closed: "Disposed",
    stopped: "Message decoding failed",
    spawn: () => Object.assign(new EventTarget(), { terminate() {} }) as Worker,
  });
  const signal = new AbortController().signal;
  const first = pool.run(signal, () => {});
  const second = pool.run(signal, (worker) =>
    worker.dispatchEvent(new Event("messageerror")),
  );
  await expect(first).rejects.toThrow("Message decoding failed");
  await expect(second).rejects.toThrow("Message decoding failed");
  const result = pool.run(signal, (worker, id) =>
    worker.dispatchEvent(
      new MessageEvent("message", { data: { id, value: "ready" } }),
    ),
  );
  await expect(result).resolves.toBe("ready");
  pool.dispose();
});

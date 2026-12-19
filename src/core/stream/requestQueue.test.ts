import { expect, it, vi } from "vitest";

import { createRequestQueue } from "./requestQueue";

const admission = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((started) => {
    resolve = started;
  });
  return { promise, resolve };
};

it("re-polls priorities at admission and completes a fetch during the unwanted grace period", async () => {
  const queue = createRequestQueue({ networkSlots: 1, decodeSlots: 1 });
  let blockedPriority = 5;
  let queuedPriority = 1;
  const order: string[] = [];
  let finish!: () => void;
  const { promise: started, resolve: signalStarted } = admission();
  const blocker = queue.enqueue({
    lane: "network",
    priority: () => blockedPriority,
    run: async () => {
      order.push("first");
      await new Promise<void>((resolve) => {
        finish = resolve;
        signalStarted();
      });
      return "fetched";
    },
  });
  const stale = queue.enqueue({
    lane: "network",
    priority: () => queuedPriority,
    run: async () => order.push("stale"),
  });
  const dropped = expect(stale.result).rejects.toMatchObject({
    name: "AbortError",
  });
  const remaining = queue.enqueue({
    lane: "network",
    priority: () => 1,
    run: async () => order.push("wanted"),
  });
  await started;
  blockedPriority = -1;
  queuedPriority = -1;
  queue.pump();
  expect(order).toEqual(["first"]);
  finish();
  await expect(blocker.result).resolves.toBe("fetched");
  await dropped;
  await remaining.result;
  expect(order).toEqual(["first", "wanted"]);
  queue.dispose();
});

it("keeps decode slots independent and caps known HTTP/1.1 origins", async () => {
  const queue = createRequestQueue({ decodeSlots: 1 });
  const held: (() => void)[] = [];
  const { promise: firstSix, resolve: sixStarted } = admission();
  const { promise: last, resolve: lastStarted } = admission();
  const reads = Array.from({ length: 7 }, () =>
    queue.enqueue({
      lane: "network",
      origin: "https://source.test",
      protocol: "http/1.1",
      priority: () => 1,
      run: () =>
        new Promise<void>((resolve) => {
          held.push(resolve);
          if (held.length === 6) sixStarted();
          if (held.length === 7) lastStarted();
        }),
    }),
  );
  const decode = queue.enqueue({
    lane: "decode",
    priority: () => 1,
    run: async () => "decoded",
  });
  await expect(decode.result).resolves.toBe("decoded");
  await firstSix;
  expect(held).toHaveLength(6);
  held[0]!();
  await reads[0]!.result;
  await last;
  held.forEach((resolve) => resolve());
  await Promise.all(reads.map((ticket) => ticket.result));
  queue.dispose();
});

it("times out a fetch, rests for backoff, and admits the next attempt", async () => {
  vi.useFakeTimers();
  const queue = createRequestQueue({
    decodeSlots: 1,
    timeoutMs: 120,
    now: Date.now,
  });
  let signal: AbortSignal | undefined;
  let attempts = 0;
  try {
    const ticket = queue.enqueue({
      lane: "network",
      priority: () => 1,
      run: (current) => {
        attempts += 1;
        signal ??= current;
        return attempts === 1
          ? new Promise<number>(() => {})
          : Promise.resolve(attempts);
      },
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(signal?.aborted).toBe(true);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    await expect(ticket.result).resolves.toBe(2);
  } finally {
    queue.dispose();
    vi.useRealTimers();
  }
});

it("fills available slots by priority and breaks ties in arrival order", async () => {
  const pending = createRequestQueue({ networkSlots: 8, decodeSlots: 2 });
  const startTime: string[] = [];
  const initialBatch = admission();
  const replacements = admission();
  const complete = new Map<string, () => void>();
  const task = (
    fieldName: string,
    lane: "network" | "decode",
    priority: number,
    baseOrigin?: string,
  ) =>
    pending.enqueue({
      lane,
      priority: () => priority,
      origin: baseOrigin,
      protocol: baseOrigin === "https://h1.test" ? "http/1.1" : "h2",
      run: () =>
        new Promise<void>((fulfill) => {
          startTime.push(fieldName);
          complete.set(fieldName, fulfill);
          if (startTime.length === 10) initialBatch.resolve();
          if (startTime.length === 12) replacements.resolve();
        }),
    });
  const h1 = "https://h1.test";
  const h2 = "https://h2.test";
  const handles = [
    task("n0", "network", 2, h1),
    task("n1", "network", 5, h1),
    task("n2", "network", 2, h2),
    task("n3", "network", 5, h1),
    task("n4", "network", 2, h1),
    task("n5", "network", 5, h1),
    task("n6", "network", 2, h1),
    task("n7", "network", 5, h1),
    task("n8", "network", 2, h1),
    task("n9", "network", 1, h2),
    task("n10", "network", 2, h2),
    task("d0", "decode", 1),
    task("d1", "decode", 4),
    task("d2", "decode", 4),
    task("d3", "decode", 0),
  ];
  const stale = task("d4", "decode", -1);
  await expect(stale.result).rejects.toMatchObject({ name: "AbortError" });
  await initialBatch.promise;
  expect(startTime).toEqual([
    "n1",
    "n3",
    "n5",
    "n7",
    "d1",
    "d2",
    "n0",
    "n2",
    "n4",
    "n10",
  ]);
  complete.get("n1")!();
  complete.get("d1")!();
  await replacements.promise;
  expect(startTime.slice(10)).toEqual(["n6", "d0"]);
  pending.dispose();
  await Promise.allSettled(handles.map((ticket) => ticket.result));
});

it("skips blocked jobs without delaying available workers", async () => {
  const pending = createRequestQueue({ decodeSlots: 1 });
  const startTime: string[] = [];
  const lastStarted = admission();
  const task = (
    fieldName: string,
    priority: number,
    canStart?: () => boolean,
  ) =>
    pending.enqueue({
      lane: "network",
      priority: () => priority,
      canStart,
      run: () =>
        new Promise<void>(() => {
          startTime.push(fieldName);
          if (fieldName === "e0") lastStarted.resolve();
        }),
    });
  const handles = [
    task("e0", 1),
    task("e1", 3, () => true),
    task("e2", 2),
    task("e3", 4, () => false),
    task("e4", 2, () => true),
  ];
  await lastStarted.promise;
  expect(startTime).toEqual(["e1", "e2", "e4", "e0"]);
  pending.dispose();
  await Promise.allSettled(handles.map((ticket) => ticket.result));
});

it("reads each priority once before dispatch", async () => {
  const pending = createRequestQueue({ networkSlots: 4, decodeSlots: 1 });
  const firstStarted = admission();
  let invocations = 0;
  const handles = Array.from({ length: 40 }, (_, itemIndex) =>
    pending.enqueue({
      lane: "network",
      priority: () => {
        invocations += 1;
        return itemIndex % 7;
      },
      run: () => new Promise<void>(() => firstStarted.resolve()),
    }),
  );
  await firstStarted.promise;
  expect(invocations).toBe(40);
  pending.dispose();
  await Promise.allSettled(handles.map((ticket) => ticket.result));
});

it("releases a stale surface transfer before admitting its replacement", async () => {
  const queue = createRequestQueue({ networkSlots: 1, decodeSlots: 1 });
  const started = admission();
  const order: string[] = [];
  let priority = 1;
  const first = queue.enqueue({
    lane: "network",
    cancelWhenUnused: true,
    priority: () => priority,
    run: (signal) =>
      new Promise<void>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            order.push("abort");
            reject(signal.reason);
          },
          { once: true },
        );
        started.resolve();
      }),
  });
  const canceled = expect(first.result).rejects.toMatchObject({
    name: "AbortError",
  });
  await started.promise;
  priority = -1;
  const replacement = queue.enqueue({
    lane: "network",
    priority: () => 1,
    run: async () => order.push("replacement"),
  });
  await Promise.all([canceled, replacement.result]);
  expect(order).toEqual(["abort", "replacement"]);
  queue.dispose();
});

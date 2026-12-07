import { expect, it, vi } from "vitest";

import { createRequestQueue } from "./requestQueue";

it("re-polls priorities at admission and completes a fetch during the unwanted grace period", async () => {
  const queue = createRequestQueue({ networkSlots: 1, decodeSlots: 1 });
  let blockedPriority = 5;
  let queuedPriority = 1;
  const order: string[] = [];
  let finish!: () => void;
  const blocker = queue.enqueue({
    lane: "network",
    priority: () => blockedPriority,
    run: async () => {
      order.push("first");
      await new Promise<void>((resolve) => {
        finish = resolve;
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
  await Promise.resolve();
  await Promise.resolve();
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
  const reads = Array.from({ length: 7 }, () =>
    queue.enqueue({
      lane: "network",
      origin: "https://source.test",
      protocol: "http/1.1",
      priority: () => 1,
      run: () => new Promise<void>((resolve) => held.push(resolve)),
    }),
  );
  const decode = queue.enqueue({
    lane: "decode",
    priority: () => 1,
    run: async () => "decoded",
  });
  await expect(decode.result).resolves.toBe("decoded");
  expect(held).toHaveLength(6);
  held[0]!();
  await reads[0]!.result;
  await Promise.resolve();
  await Promise.resolve();
  expect(held).toHaveLength(7);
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

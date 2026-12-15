import { expect, it } from "vitest";

import { createUploadQueue } from "./uploadQueue";

it("admits useful uploads by priority and allows one indivisible overrun", () => {
  let now = 0;
  const queue = createUploadQueue(
    () => {},
    () => now,
  );
  const shown: string[] = [];
  const upload = (tile: string, priority: number, ms: number) => {
    queue.enqueue({
      priority: () => priority,
      run() {
        shown.push(tile);
        now += ms;
      },
    });
  };
  upload("stale", -1, 4);
  upload("detail", 1, 1);
  upload("fallback", 3, 2);
  upload("sibling", 2, 2);
  expect(queue.flush(3)).toEqual({ jobs: 2, elapsedMs: 4, pending: 1 });
  expect(shown).toEqual(["fallback", "sibling"]);
  expect(queue.flush(3)).toEqual({ jobs: 1, elapsedMs: 1, pending: 0 });
  expect(shown).toEqual(["fallback", "sibling", "detail"]);
});

it("keeps equal priorities in order as jobs arrive or cancel", () => {
  let timestamp = 0;
  const workQueue = createUploadQueue(
    () => {},
    () => timestamp,
  );
  const uploaded: string[] = [];
  const cancel = new Map<string, () => void>();
  const uploadData = (
    mapTile: string,
    priority: number,
    durationMs = 1,
    afterUpload?: () => void,
  ) => {
    cancel.set(
      mapTile,
      workQueue.enqueue({
        priority: () => priority,
        run() {
          uploaded.push(mapTile);
          timestamp += durationMs;
          afterUpload?.();
        },
      }),
    );
  };
  uploadData("a", 1);
  uploadData("b", 2, 1, () => {
    uploadData("b2", 2);
    uploadData("b3", 3);
  });
  uploadData("c", 2, 1, () => cancel.get("d")!());
  uploadData("d", 1);
  uploadData("e", -1);
  uploadData("f", 2);
  uploadData("g", 1, 1, () => uploadData("g2", -1));
  expect(workQueue.flush(7)).toEqual({ jobs: 7, elapsedMs: 7, pending: 1 });
  expect(uploaded).toEqual(["b", "b3", "c", "f", "b2", "a", "g"]);
  expect(workQueue.flush(7)).toEqual({ jobs: 0, elapsedMs: 0, pending: 0 });
});

it("resumes pending uploads on the next frame", () => {
  let timestamp = 0;
  const workQueue = createUploadQueue(
    () => {},
    () => timestamp,
  );
  const uploaded: number[] = [];
  for (let itemIndex = 0; itemIndex < 6; itemIndex += 1)
    workQueue.enqueue({
      priority: () => itemIndex % 3,
      run() {
        uploaded.push(itemIndex);
        timestamp += 2;
      },
    });
  expect(workQueue.flush(5)).toEqual({ jobs: 3, elapsedMs: 6, pending: 3 });
  expect(uploaded).toEqual([2, 5, 1]);
  expect(workQueue.flush(0)).toEqual({ jobs: 0, elapsedMs: 0, pending: 3 });
  expect(workQueue.flush(100)).toEqual({ jobs: 3, elapsedMs: 6, pending: 0 });
  expect(uploaded).toEqual([2, 5, 1, 4, 0, 3]);
});

it("ranks each upload once per frame", () => {
  const workQueue = createUploadQueue(
    () => {},
    () => 0,
  );
  let invocations = 0;
  for (let itemIndex = 0; itemIndex < 50; itemIndex += 1)
    workQueue.enqueue({
      priority: () => {
        invocations += 1;
        return itemIndex % 5;
      },
      run() {},
    });
  expect(workQueue.flush(1)).toMatchObject({ jobs: 50, pending: 0 });
  expect(invocations).toBe(50);
});

it("ignores a stale cancellation after the same upload is queued again", () => {
  const queue = createUploadQueue(
    () => {},
    () => 0,
  );
  const job = { priority: () => 1, run() {} };
  const cancel = queue.enqueue(job);
  cancel();
  queue.enqueue(job);
  cancel();
  expect(queue.flush(1)).toMatchObject({ jobs: 1, pending: 0 });
});

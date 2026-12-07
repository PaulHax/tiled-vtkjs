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

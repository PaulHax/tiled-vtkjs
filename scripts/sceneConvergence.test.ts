import { describe, expect, it } from "vitest";
import { coordinatorConverged, datasetsSettled } from "./sceneConvergence.ts";

type Scheduler = {
  motion: { moving: boolean; held: boolean };
  workPending: boolean;
  uploadsPending: boolean;
};
const coordinator = (overrides: Partial<Scheduler> = {}): Scheduler => ({
  motion: { moving: false, held: false },
  workPending: false,
  uploadsPending: false,
  ...overrides,
});

describe("scene completion", () => {
  it("requires a still view and empty work and upload queues", () => {
    expect(coordinatorConverged(coordinator())).toBe(true);
    for (const mutate of [
      (viewer: Scheduler) => {
        viewer.motion.moving = true;
      },
      (viewer: Scheduler) => {
        viewer.workPending = true;
      },
      (viewer: Scheduler) => {
        viewer.uploadsPending = true;
      },
    ]) {
      const scene = coordinator();
      mutate(scene);
      expect(coordinatorConverged(scene)).toBe(false);
    }
    expect(coordinatorConverged(undefined)).toBe(false);
  });

  it.each([
    { loading: 1, datasets: [{ state: "settled" }] },
    { loading: 0, datasets: [{ state: "loading" }] },
    { loading: 0, datasets: [] },
  ])("waits for dataset activity: %j", (pending) => {
    expect(datasetsSettled(pending)).toBe(false);
  });

  it("allows settlement after a permanent error", () => {
    expect(
      datasetsSettled({
        loading: 0,
        datasets: [{ state: "settled" }, { state: "error" }],
      }),
    ).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { coordinatorConverged, sceneConverged } from "./sceneConvergence.mjs";

const activity = { loading: 0, datasets: [{ state: "settled" }] };
const coordinator = (overrides = {}) => ({
  motion: { moving: false, held: false },
  workPending: false,
  submissions: { queuedJobs: 0 },
  ...overrides,
});

describe("scene convergence", () => {
  it("requires settled motion, completed work and empty submissions", () => {
    for (const mutate of [
      (scene) => {
        scene.motion.moving = true;
      },
      (scene) => {
        scene.workPending = true;
      },
      (scene) => {
        scene.submissions.queuedJobs = 1;
      },
    ]) {
      const scene = coordinator();
      mutate(scene);
      expect(sceneConverged(activity, scene)).toBe(false);
    }
    expect(coordinatorConverged(undefined)).toBe(false);
  });

  it.each([
    { loading: 1, datasets: [{ state: "settled" }] },
    { loading: 0, datasets: [{ state: "loading" }] },
    { loading: 0, datasets: [] },
  ])("waits for dataset activity: %j", (pending) => {
    expect(sceneConverged(pending, coordinator())).toBe(false);
  });

  it("returns terminal errors to the caller once work finishes", () => {
    expect(
      sceneConverged(
        { loading: 0, datasets: [{ state: "error" }] },
        coordinator(),
      ),
    ).toBe(true);
  });
});

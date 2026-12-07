import { describe, expect, it } from "vitest";
import { coordinatorConverged, sceneConverged } from "./sceneConvergence.mjs";

const activity = { loading: 0, datasets: [{ state: "settled" }] };
const coordinator = (overrides = {}) => ({
  motion: { moving: false, held: false },
  workPending: false,
  uploadsPending: false,
  ...overrides,
});

describe("scene convergence", () => {
  it("requires settled motion, completed work and empty upload queue", () => {
    for (const mutate of [
      (scene) => {
        scene.motion.moving = true;
      },
      (scene) => {
        scene.workPending = true;
      },
      (scene) => {
        scene.uploadsPending = true;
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

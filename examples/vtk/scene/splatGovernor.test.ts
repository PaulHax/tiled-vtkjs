import { afterEach, expect, it, vi } from "vitest";

import { lookAt } from "../../../src/core/sceneCamera";
import { createSplatGovernor } from "./splatGovernor";

afterEach(() => {
  vi.useRealTimers();
});

const camera = lookAt([0, 0, 10], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: [800, 600],
  devicePixelRatio: 1,
});

const simulateGesture = () => {
  vi.useFakeTimers();
  const splatLimits: (number | undefined)[] = [];
  const governor = createSplatGovernor((detail) =>
    splatLimits.push(detail?.maxSplats),
  );
  governor.frame(camera, null);
  let x = 0;
  const move = (intervalMs: number) => {
    vi.advanceTimersByTime(intervalMs);
    governor.frame({ ...camera, eye: [++x, 0, 10] }, intervalMs);
  };
  return { splatLimits, move, governor };
};

it("waits for the camera to stop before restoring full detail", () => {
  const { splatLimits, move } = simulateGesture();
  move(50);
  move(50);
  expect(splatLimits).toEqual([350000]);
  move(100);
  vi.advanceTimersByTime(100);
  expect(splatLimits).toEqual([350000]);
  vi.advanceTimersByTime(50);
  expect(splatLimits).toEqual([350000, undefined]);
});

it("keeps full detail after one slow frame or a pause", () => {
  const { splatLimits, move, governor } = simulateGesture();
  governor.frame(camera, 80);
  governor.frame(camera, 80);
  move(60);
  move(17);
  move(60);
  expect(splatLimits).toEqual([]);
});

it("keeps the selected tiles through a recovery in frame rate", () => {
  const { splatLimits, move, governor } = simulateGesture();
  move(33);
  move(33);
  for (let i = 0; i < 16; i++) move(17);
  expect(splatLimits).toEqual([600000]);
  governor.dispose();
  vi.runAllTimers();
  expect(splatLimits).toEqual([600000, undefined]);
});

export type MotionState = {
  readonly held: boolean;
  readonly moving: boolean;
};

export const createMotionSignal = (
  now: () => number = () => performance.now(),
  settleMs = 120,
) => {
  let gestures = 0;
  let lastChange = -Infinity;
  return {
    begin() {
      gestures += 1;
    },
    end() {
      if (gestures === 0) return;
      gestures -= 1;
      lastChange = now();
    },
    cameraChanged() {
      lastChange = now();
    },
    state(): MotionState {
      const held = gestures > 0;
      return { held, moving: held || now() - lastChange < settleMs };
    },
  };
};

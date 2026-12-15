import type { InteractionLimits, SceneCamera } from "tiled-vtkjs/webgpu";

export const TARGET_FRAME_MS = 1000 / 60;

const SLOW_FRAME_MS = TARGET_FRAME_MS * 1.35;
const RESTORE_DELAY_MS = 150;
const motionLimits: (InteractionLimits | undefined)[] = [
  undefined,
  { maxSplats: 1_000_000, maxPatches: 192, alphaCutoff: 0.04 },
  { maxSplats: 600_000, maxPatches: 128, alphaCutoff: 0.075 },
  { maxSplats: 350_000, maxPatches: 80, alphaCutoff: 0.1 },
  { maxSplats: 200_000, maxPatches: 64, alphaCutoff: 0.12 },
];

export const createSplatGovernor = (
  setLimits: (limits?: InteractionLimits) => void,
) => {
  let tier = 0;
  let previousCamera: SceneCamera | undefined;
  let slowFrames = 0;
  let framesToSkip = 0;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;

  const restore = () => {
    clearTimeout(restoreTimer);
    slowFrames = framesToSkip = 0;
    if (tier) setLimits();
    tier = 0;
  };

  return {
    reduced: () => tier > 0,
    frame(camera: SceneCamera, intervalMs: number | null) {
      const moved = previousCamera && camera !== previousCamera;
      previousCamera = camera;
      if (!moved) {
        slowFrames = 0;
        return;
      }
      // Refine only at rest to avoid repeated tile swaps.
      if (framesToSkip) framesToSkip--;
      else if (intervalMs === null || intervalMs <= SLOW_FRAME_MS)
        slowFrames = 0;
      else if (++slowFrames >= 2 && tier < motionLimits.length - 1) {
        const steps = Math.round(intervalMs / TARGET_FRAME_MS);
        tier = Math.min(motionLimits.length - 1, tier + steps);
        setLimits(motionLimits[tier]);
        // Wait for the previous selection to clear the queue and finish fading.
        framesToSkip = 8;
        slowFrames = 0;
      }
      clearTimeout(restoreTimer);
      if (tier) restoreTimer = setTimeout(restore, RESTORE_DELAY_MS);
    },
    dispose: restore,
  };
};

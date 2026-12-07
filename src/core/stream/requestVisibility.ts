import type { Vec3 } from "../geometry";
import {
  projectedErrorCssPx,
  projectToCssPx,
  type SceneCamera,
} from "../sceneCamera";

export const leavesViewportBeforeLoad = (
  previous: SceneCamera,
  current: SceneCamera,
  center: Vec3,
  radius: number,
  elapsedMs: number,
  networkMs: number,
): boolean => {
  if (elapsedMs < 8 || elapsedMs > 120 || networkMs <= 0) return false;
  const a = projectToCssPx(previous, center);
  const b = projectToCssPx(current, center);
  if (!a || !b) return false;
  const multiplier = Math.min(1000, networkMs) / elapsedMs;
  const x = b[0] + (b[0] - a[0]) * multiplier;
  const y = b[1] + (b[1] - a[1]) * multiplier;
  const [left, top, width, height] = current.projection.viewport;
  const { eye, forward } = current;
  const depth =
    (center[0] - eye[0]) * forward[0] +
    (center[1] - eye[1]) * forward[1] +
    (center[2] - eye[2]) * forward[2];
  const margin = projectedErrorCssPx(current, radius, depth - radius);
  return (
    x < left - margin ||
    x > left + width + margin ||
    y < top - margin ||
    y > top + height + margin
  );
};

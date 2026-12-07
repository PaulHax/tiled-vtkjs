// @ts-check

/** @typedef {Pick<import('../src/core/streamedSceneCoordinator').StreamedSceneCoordinatorStats, 'motion' | 'workPending' | 'uploadsPending'>} Coordinator */

/**
 * Shared by the live replay wait and the offline settle-marker check.
 * @param {Coordinator | null | undefined} coordinator
 */
export const coordinatorConverged = (coordinator) => {
  if (!coordinator) return false;
  return (
    coordinator.motion?.moving === false &&
    coordinator.workPending === false &&
    coordinator.uploadsPending === false
  );
};

/** @param {{ loading: number, datasets: readonly { state: string }[] }} activity */
export const datasetsSettled = (activity) =>
  activity.loading === 0 &&
  activity.datasets.length > 0 &&
  activity.datasets.every(
    ({ state }) => state === "settled" || state === "error",
  );

/**
 * @param {Parameters<typeof datasetsSettled>[0]} activity
 * @param {Coordinator} coordinator
 */
export const sceneConverged = (activity, coordinator) =>
  datasetsSettled(activity) && coordinatorConverged(coordinator);

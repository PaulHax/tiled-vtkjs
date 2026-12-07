// @ts-check

/** @typedef {Pick<import('../src/core/streamedSceneCoordinator').StreamedSceneCoordinatorStats, 'motion' | 'workPending' | 'submissions'>} Coordinator */

/**
 * Shared by the live replay wait and the offline settle-marker check.
 * @param {Coordinator | null | undefined} coordinator
 */
export const coordinatorConverged = (coordinator) => {
  if (!coordinator) return false;
  return (
    coordinator.motion?.moving === false &&
    coordinator.workPending === false &&
    coordinator.submissions.queuedJobs === 0
  );
};

/**
 * Wait for camera motion and scheduled scene work.
 * @param {{ loading: number, datasets: readonly { state: string }[] }} activity
 * @param {Coordinator} coordinator
 */
export const sceneConverged = (activity, coordinator) =>
  activity.loading === 0 &&
  activity.datasets.length > 0 &&
  activity.datasets.every(
    ({ state }) => state === "settled" || state === "error",
  ) &&
  coordinatorConverged(coordinator);

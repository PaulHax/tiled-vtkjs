import type { StreamedSceneCoordinatorStats } from "../src/core/streamedSceneCoordinator";

/** All trace fields are optional across versions. */
type Scheduler = Partial<
  Pick<
    StreamedSceneCoordinatorStats,
    "motion" | "workPending" | "uploadsPending"
  >
>;
type ActivitySample = {
  loading: number;
  datasets: readonly { state: string }[];
};

export const coordinatorConverged = (
  coordinator: Scheduler | null | undefined,
) =>
  coordinator?.motion?.moving === false &&
  coordinator.workPending === false &&
  coordinator.uploadsPending === false;

export const datasetsSettled = (activity: ActivitySample) =>
  activity.loading === 0 &&
  activity.datasets.length > 0 &&
  activity.datasets.every(
    ({ state }) => state === "settled" || state === "error",
  );

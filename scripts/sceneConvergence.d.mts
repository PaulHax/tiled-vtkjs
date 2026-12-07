import type { StreamedSceneCoordinatorStats } from "../src/core/streamedSceneCoordinator";

type Coordinator = Pick<
  StreamedSceneCoordinatorStats,
  "motion" | "workPending" | "uploadsPending"
>;

export function coordinatorConverged(
  coordinator: Coordinator | null | undefined,
): boolean;

type Activity = { loading: number; datasets: readonly { state: string }[] };

export function datasetsSettled(activity: Activity): boolean;

export function sceneConverged(
  activity: Activity,
  coordinator: Coordinator,
): boolean;

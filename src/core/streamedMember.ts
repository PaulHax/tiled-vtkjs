import type { PickedFeature } from "./featureMetadata";
import type { ScenePoint } from "./frames";
import type { SceneCamera } from "./sceneCamera";

export type OutstandingWork = {
  /** Logical queued or in-flight operations still needed for convergence. */
  readonly operations: number;
  /** Monotonic evidence that work completed, failed, was evicted, or admitted. */
  readonly progressSerial: number;
};

export type StreamedWorkInputs = {
  readonly work: OutstandingWork;
  readonly physicalTileOperations: number;
  readonly physicalHierarchyOperations: number;
  readonly residentBytes: number;
};

export type MemberPickResult =
  | {
      readonly status: "hit";
      /**
       * Positive distance from ray origin along its normalized direction, in
       * the drawn frame. Comparable across members, so a nearer one can veto.
       */
      readonly rayDepth: number;
      /**
       * The canonical scene point the host may store. The drawn ray can use
       * a different frame, such as terrain with vertical exaggeration.
       */
      readonly scenePoint: ScenePoint;
      readonly distancePx: number;
      readonly feature?: PickedFeature;
    }
  | { readonly status: "miss" };

export type OcclusionResult =
  | { readonly status: "hit"; readonly rayDepth: number }
  | { readonly status: "clear" };

/** The one pick-to-occlusion projection every member shares. */
export const occlusionFromPick = (
  result: MemberPickResult | undefined,
): OcclusionResult | undefined =>
  result === undefined
    ? undefined
    : result.status === "hit"
      ? { status: "hit", rayDepth: result.rayDepth }
      : { status: "clear" };

/** Scheduling and lifetime shared by every registered member. */
export type StreamedWorkMember = {
  setActive(active: boolean): void;
  beginInteraction(): void;
  endInteraction(): void;
  prepareFrame(): void;
  workInputs(): StreamedWorkInputs;
  dispose(): void;
};

export type SceneWorkMember = StreamedWorkMember & {
  setSceneCamera(camera: SceneCamera): void;
};

/** Owns source data and selection, then publishes a desired draw set. */
export type SceneStreamedMember<DrawSet> = SceneWorkMember & {
  drawSet(): DrawSet;
};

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
       * The hit in canonical scene coordinates — NOT `origin + direction * rayDepth`
       * whenever the member draws in a transformed frame (terrain vertical
       * exaggeration). This is the value the host may store.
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
  result: MemberPickResult | null,
): OcclusionResult | null =>
  result === null
    ? null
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

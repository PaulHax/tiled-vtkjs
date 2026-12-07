import type { SceneCamera } from "./sceneCamera";

/**
 * Passes in draw order. The ground and opaque passes establish depth before
 * translucent content and splats composite over it.
 */
export type RenderPassKind =
  | "ground"
  | "opaque"
  | "alphaMask"
  | "translucent"
  | "splat";

export type FrameContext = {
  readonly camera: SceneCamera;
  /** Monotonic paint counter. */
  readonly frame: number;
  readonly timestamp: number;
};

/**
 * The backend half of a scene member. Streaming members decide what to draw;
 * a render layer owns the GPU resources for it. Each paint the host calls
 * `prepare` on every layer, drains the shared upload queue once, then calls
 * `commit`, so per-frame camera-relative state reflects the uploads that
 * actually landed this frame.
 */
export type RenderLayer = {
  readonly pass: RenderPassKind;
  /** Queue uploads for what this frame needs; never writes to the device. */
  prepare(context: FrameContext): void;
  /** Write per-frame state, such as camera-relative offsets, for resident content. */
  commit(context: FrameContext): void;
  /** Bytes of GPU memory this layer has allocated, measured, not estimated. */
  residentBytes(): number;
  /** Drop GPU resources after device loss; CPU data is rebuilt from on the next frame. */
  releaseGraphicsResources(): void;
  dispose(): void;
};

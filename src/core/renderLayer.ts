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
  | "splat"
  | "overlay";

export type FrameContext = {
  readonly camera: SceneCamera;
  /** Monotonic paint counter. */
  readonly frame: number;
  readonly timestamp: number;
  /** Includes active gestures and recent camera motion. */
  readonly moving: boolean;
};

/** Draw at canvas resolution after the forward pass. Depth is read-only. */
export type OverlayContext = Readonly<{
  device: GPUDevice;
  pass: GPURenderPassEncoder;
  /** Color target format. */
  format: GPUTextureFormat;
  /** Canvas width and height in device pixels. */
  canvasSize: readonly [number, number];
  /**
   * Opaque depth as a single-sample reversed-Z `depth32float` texture.
   */
  depth: GPUTextureView;
  /**
   * Sample depth at `floor(canvasPixel * depthScale)` when render sizes differ.
   */
  depthScale: readonly [number, number];
}>;

/**
 * The backend half of a scene member. Streaming members decide what to draw;
 * a render layer owns the GPU resources for it. Each paint the host calls
 * `prepare` on every layer, drains the shared upload queue once, then calls
 * `commit`, so per-frame camera-relative state reflects the uploads that
 * actually landed this frame.
 */
export type RenderLayer = {
  readonly pass: RenderPassKind;
  /** Forward pass pixel target during sustained GPU pressure while navigating. */
  readonly motionPixelBudget?: number;
  /** Queue uploads for what this frame needs; never writes to the device. */
  prepare(context: FrameContext): void;
  /** Write per-frame state, such as camera-relative offsets, for resident content. */
  commit(context: FrameContext): void;
  /** Ground coverage for compositing. A zero opacity layer skips its draw. */
  readonly groundBlend?: {
    readonly opacity: number;
    setExcluded(excluded: boolean): void;
  };
  /** Encode overlays last, in layer order. */
  encodeOverlay?(ctx: OverlayContext): void;
  /** Bytes of GPU memory this layer has allocated, measured, not estimated. */
  residentBytes(): number;
  /** Drop GPU resources after device loss; CPU data is rebuilt from on the next frame. */
  releaseGraphicsResources(): void;
  dispose(): void;
};

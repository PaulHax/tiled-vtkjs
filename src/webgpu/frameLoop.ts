import type { FrameReport } from "./sceneHost";

export type RenderTick = {
  readonly timestamp: number;
  readonly intervalMs: number | null;
  /** A pending GPU submission prevented a render since the last paint. */
  readonly gpuBackpressure?: boolean;
};

export type FrameLoopOptions = {
  readonly host: {
    ready(): Promise<void>;
    render(tick: RenderTick): FrameReport | null;
    gpuTelemetry(): { readonly framesInFlight: number };
  };
  /** Update the scene before rendering. */
  readonly beforeRender?: (timestamp: number) => void;
  readonly afterRender?: (report: FrameReport, timestamp: number) => void;
  /** Request continuous frames during gestures, animation or pending work. */
  readonly keepAlive?: () => boolean;
  /** Pause above this many outstanding GPU submissions. Defaults to two. */
  readonly maxFramesInFlight?: number;
  readonly onError?: (error: unknown) => void;
  readonly requestFrame?: (callback: (timestamp: number) => void) => number;
  readonly cancelFrame?: (handle: number) => void;
  /** Schedule a task during device setup. Defaults to MessageChannel. */
  readonly requestTask?: (onComplete: () => void) => void;
};

type FrameMetrics = Readonly<{
  ticks: number;
  renderedFrames: number;
  /** Ticks lost to the GPU submission limit. */
  inFlightSkips: number;
  running: boolean;
}>;

export type FrameLoop = {
  /** Request one frame. Repeated requests coalesce. */
  invalidate(): void;
  stats(): FrameMetrics;
  dispose(): void;
};

/**
 * Sleep between invalidations unless keepAlive requests another frame.
 * During device setup, run selection in tasks so requests can start early.
 */
export const createFrameLoop = (options: FrameLoopOptions): FrameLoop => {
  const requestFrame =
    options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
  const cancelFrame =
    options.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
  const channel = options.requestTask ? undefined : new MessageChannel();
  const maxFramesInFlight = options.maxFramesInFlight ?? 2;
  let pendingTick: number | "task" | undefined;
  let invalidated = false;
  let disposed = false;
  let devicePending = false;
  let deviceReady = false;
  let lastRenderTime: number | null = null;
  let ticks = 0;
  let renderedFrames = 0;
  let inFlightSkips = 0;
  let gpuBackpressure = false;

  const runSelectionTask = () => {
    if (pendingTick === "task") tick(performance.now());
  };
  if (channel) channel.port1.onmessage = runSelectionTask;

  const schedule = () => {
    if (disposed || pendingTick === "task") return;
    if (invalidated && (!deviceReady || devicePending)) {
      if (pendingTick !== undefined) cancelFrame(pendingTick);
      pendingTick = "task";
      if (options.requestTask) options.requestTask(runSelectionTask);
      else channel!.port2.postMessage(null);
    } else if (pendingTick === undefined) {
      pendingTick = requestFrame(tick);
    }
  };

  const waitForDevice = async () => {
    if (devicePending) return;
    devicePending = true;
    try {
      await options.host.ready();
    } catch (error) {
      if (!disposed) options.onError?.(error);
      return;
    } finally {
      devicePending = false;
    }
    deviceReady = true;
    invalidate();
  };

  const invalidate = () => {
    invalidated = true;
    schedule();
  };

  const tick = (timestamp: number) => {
    pendingTick = undefined;
    if (disposed) return;
    ticks += 1;
    if (!invalidated && !options.keepAlive?.()) {
      lastRenderTime = null;
      gpuBackpressure = false;
      return;
    }
    if (options.host.gpuTelemetry().framesInFlight > maxFramesInFlight) {
      inFlightSkips += 1;
      gpuBackpressure = true;
      schedule();
      return;
    }
    invalidated = false;
    try {
      options.beforeRender?.(timestamp);
      const report = options.host.render({
        timestamp,
        ...(gpuBackpressure ? { gpuBackpressure } : {}),
        intervalMs: lastRenderTime === null ? null : timestamp - lastRenderTime,
      });
      gpuBackpressure = false;
      if (report) {
        deviceReady = true;
        lastRenderTime = timestamp;
        renderedFrames += 1;
        invalidated ||= report.uploadsPending;
        options.afterRender?.(report, timestamp);
      } else {
        lastRenderTime = null;
        void waitForDevice();
      }
    } catch (error) {
      lastRenderTime = null;
      gpuBackpressure = false;
      options.onError?.(error);
    }
    schedule();
  };

  return {
    invalidate,
    stats: () => ({
      ticks,
      renderedFrames,
      inFlightSkips,
      running: !disposed && (devicePending || pendingTick !== undefined),
    }),
    dispose() {
      disposed = true;
      if (typeof pendingTick === "number") cancelFrame(pendingTick);
      pendingTick = undefined;
      channel?.port1.close();
      channel?.port2.close();
    },
  };
};

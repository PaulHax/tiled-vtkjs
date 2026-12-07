import type { FrameReport } from "./sceneHost";

export type RenderTick = {
  readonly timestamp: number;
  readonly intervalMs: number | null;
};

export type FrameLoopOptions = {
  readonly host: {
    ready(): Promise<void>;
    render(tick: RenderTick): FrameReport | null;
    gpuTelemetry(): { readonly framesInFlight: number };
  };
  /** Runs at the start of every rendered tick, before the host prepares. */
  readonly beforeRender?: (timestamp: number) => void;
  readonly afterRender?: (report: FrameReport, timestamp: number) => void;
  /**
   * Keeps the loop ticking without an `invalidate` call, for held gestures,
   * camera animation and work the view still owes a paint.
   */
  readonly keepAlive?: () => boolean;
  /** Ticks are skipped while more frames than this await GPU completion. */
  readonly maxFramesInFlight?: number;
  readonly onError?: (error: unknown) => void;
  readonly requestFrame?: (callback: (timestamp: number) => void) => number;
  readonly cancelFrame?: (handle: number) => void;
};

export type FrameLoopStats = {
  readonly ticks: number;
  readonly renderedFrames: number;
  /** Ticks skipped because too many frames were still on the GPU. */
  readonly inFlightSkips: number;
  readonly running: boolean;
};

export type FrameLoop = {
  /** Render at the next animation frame. */
  invalidate(): void;
  stats(): FrameLoopStats;
  dispose(): void;
};

/**
 * A free-running animation-frame loop. Each tick renders and submits without
 * waiting for the GPU, so the interval between rendered frames is the
 * interval between animation-frame timestamps. The loop stops requesting
 * frames when nothing invalidated it and `keepAlive` reports no work.
 */
export const createFrameLoop = (options: FrameLoopOptions): FrameLoop => {
  const requestFrame =
    options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
  const cancelFrame =
    options.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
  const maxFramesInFlight = options.maxFramesInFlight ?? 2;
  let handle = 0;
  let invalidated = false;
  let disposed = false;
  let waitingForDevice = false;
  let previousTimestamp: number | null = null;
  let ticks = 0;
  let renderedFrames = 0;
  let inFlightSkips = 0;

  const schedule = () => {
    if (disposed || handle || waitingForDevice) return;
    handle = requestFrame(tick);
  };

  const awaitDevice = () => {
    waitingForDevice = true;
    previousTimestamp = null;
    options.host.ready().then(
      () => {
        waitingForDevice = false;
        invalidated = true;
        schedule();
      },
      (error: unknown) => {
        waitingForDevice = false;
        options.onError?.(error);
      },
    );
  };

  const tick = (timestamp: number) => {
    handle = 0;
    if (disposed) return;
    ticks += 1;
    const wanted = invalidated || (options.keepAlive?.() ?? false);
    if (!wanted) {
      previousTimestamp = null;
      return;
    }
    if (options.host.gpuTelemetry().framesInFlight > maxFramesInFlight) {
      inFlightSkips += 1;
      schedule();
      return;
    }
    invalidated = false;
    try {
      options.beforeRender?.(timestamp);
      const report = options.host.render({
        timestamp,
        intervalMs:
          previousTimestamp === null ? null : timestamp - previousTimestamp,
      });
      if (!report) {
        awaitDevice();
        return;
      }
      previousTimestamp = timestamp;
      renderedFrames += 1;
      if (report.uploadsPending) invalidated = true;
      options.afterRender?.(report, timestamp);
    } catch (error) {
      previousTimestamp = null;
      options.onError?.(error);
    }
    schedule();
  };

  return {
    invalidate() {
      invalidated = true;
      schedule();
    },
    stats: () => ({
      ticks,
      renderedFrames,
      inFlightSkips,
      running: waitingForDevice || handle !== 0,
    }),
    dispose() {
      disposed = true;
      if (handle) cancelFrame(handle);
      handle = 0;
    },
  };
};

import { setTimeout } from "node:timers/promises";
import type { Page } from "playwright";

const FRAME_PIXEL_TIMEOUT_MS = 30_000;

type Probe = { readonly x: number; readonly y: number };
type Frame = { readonly pixels: readonly (readonly number[])[] };
export type CanvasFramePixels = {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly bgra: boolean;
};
type Captures = {
  readonly frames: Promise<Frame>[];
  readonly listeners: Set<() => void>;
  latest?: { readonly index: number; readonly frame: Frame };
};

/** Copy probes in the same queue submission as each canvas draw. */
export const captureWebGpuFramePixels = async (
  page: Page,
  probes: readonly Probe[],
  canvasEvent?: string,
) => {
  const key = "__webgpuFramePixels";
  await page.addInitScript(
    ({ key, probes, canvasEvent }) => {
      const contexts = new WeakMap<GPUCanvasContext, GPUCanvasConfiguration>();
      const current = new WeakMap<
        GPUQueue,
        { configuration: GPUCanvasConfiguration; texture: GPUTexture }
      >();
      const captures: Captures = { frames: [], listeners: new Set() };
      let canvasFrame = 0;
      let lastDelivered = -1;
      Object.defineProperty(window, key, { value: captures });

      const configure = GPUCanvasContext.prototype.configure;
      GPUCanvasContext.prototype.configure = function (configuration) {
        contexts.set(this, configuration);
        configure.call(this, {
          ...configuration,
          usage:
            (configuration.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) |
            GPUTextureUsage.COPY_SRC,
        });
      };
      const getCurrentTexture = GPUCanvasContext.prototype.getCurrentTexture;
      GPUCanvasContext.prototype.getCurrentTexture = function () {
        const texture = getCurrentTexture.call(this);
        const configuration = contexts.get(this);
        if (configuration)
          current.set(configuration.device.queue, { configuration, texture });
        return texture;
      };

      const submit = GPUQueue.prototype.submit;
      GPUQueue.prototype.submit = function (commands) {
        const canvas = current.get(this);
        if (!canvas) return submit.call(this, commands);
        current.delete(this);
        const { texture, configuration } = canvas;
        const { device, format } = configuration;
        if (canvasEvent) {
          const { width, height } = texture;
          const bytesPerRow = Math.ceil(width / 64) * 256;
          const buffer = device.createBuffer({
            size: bytesPerRow * height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          const encoder = device.createCommandEncoder();
          encoder.copyTextureToBuffer(
            { texture },
            { buffer, bytesPerRow },
            { width, height },
          );
          const index = canvasFrame++;
          submit.call(this, [...commands, encoder.finish()]);
          void buffer.mapAsync(GPUMapMode.READ).then(
            () => {
              try {
                if (index <= lastDelivered) return;
                lastDelivered = index;
                // The mapped bytes are valid during the synchronous event.
                window.dispatchEvent(
                  new CustomEvent<CanvasFramePixels>(canvasEvent, {
                    detail: {
                      data: new Uint8Array(buffer.getMappedRange()),
                      width,
                      height,
                      bytesPerRow,
                      bgra: format.startsWith("bgra"),
                    },
                  }),
                );
              } finally {
                buffer.destroy();
              }
            },
            () => buffer.destroy(),
          );
          return;
        }
        const stride = 256;
        const buffer = device.createBuffer({
          size: stride * probes.length,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const encoder = device.createCommandEncoder();
        probes.forEach(({ x, y }, index) => {
          encoder.copyTextureToBuffer(
            { texture, origin: { x, y } },
            { buffer, offset: index * stride, bytesPerRow: stride },
            { width: 1, height: 1 },
          );
        });
        submit.call(this, [...commands, encoder.finish()]);
        const index = captures.frames.length;
        captures.frames.push(
          buffer.mapAsync(GPUMapMode.READ).then(() => {
            const bytes = new Uint8Array(buffer.getMappedRange());
            const pixels = probes.map((_, index) => {
              const offset = index * stride;
              const bgra = format.startsWith("bgra");
              return [
                bytes[offset + (bgra ? 2 : 0)]!,
                bytes[offset + 1]!,
                bytes[offset + (bgra ? 0 : 2)]!,
              ];
            });
            buffer.destroy();
            const frame = { pixels };
            if (!captures.latest || index > captures.latest.index) {
              captures.latest = { index, frame };
              if (index === captures.frames.length - 1) {
                for (const listener of captures.listeners) listener();
              }
            }
            return frame;
          }),
        );
      };
    },
    { key, probes, canvasEvent },
  );
  return {
    read: () =>
      page.evaluate(
        (name) =>
          Promise.all(
            (window as unknown as Record<string, Captures>)[name]!.frames,
          ),
        key,
      ),
    /** An undefined entry leaves that probe unconstrained for this frame. */
    async waitFor(pixels: readonly (readonly number[] | undefined)[]) {
      const message =
        "Timed out waiting for submitted WebGPU pixels " +
        JSON.stringify(pixels);
      const waiting = page.evaluate(
        ({ key, pixels, message, timeout }) => {
          const captures = (window as unknown as Record<string, Captures>)[
            key
          ]!;
          const matches = () => {
            const latest = captures.latest;
            return (
              latest?.index === captures.frames.length - 1 &&
              latest.frame.pixels.length === pixels.length &&
              pixels.every(
                (target, index) =>
                  target === undefined ||
                  JSON.stringify(latest.frame.pixels[index]) ===
                    JSON.stringify(target),
              )
            );
          };
          if (matches()) return;
          return new Promise<void>((resolve, reject) => {
            const check = () => {
              if (!matches()) return;
              window.clearTimeout(watchdog);
              captures.listeners.delete(check);
              resolve();
            };
            const watchdog = window.setTimeout(() => {
              captures.listeners.delete(check);
              reject(new Error(message));
            }, timeout);
            captures.listeners.add(check);
          });
        },
        { key, pixels, message, timeout: FRAME_PIXEL_TIMEOUT_MS },
      );
      // A stalled tab cannot dispatch the cleanup timer.
      const watchdog = new AbortController();
      try {
        await Promise.race([
          waiting,
          setTimeout(FRAME_PIXEL_TIMEOUT_MS, undefined, {
            signal: watchdog.signal,
          }).then(() => {
            throw new Error(message);
          }),
        ]);
      } finally {
        watchdog.abort();
      }
    },
  };
};

import type { Page } from "playwright";

type Probe = { readonly x: number; readonly y: number };
type Frame = { readonly pixels: readonly (readonly number[])[] };
type Captures = {
  readonly frames: Promise<Frame>[];
  latest?: { readonly index: number; readonly frame: Frame };
};

/** Copy probes in the same queue submission as each canvas draw. */
export const captureWebGpuFramePixels = async (
  page: Page,
  probes: readonly Probe[],
) => {
  const key = "__webgpuFramePixels";
  await page.addInitScript(
    ({ key, probes }) => {
      const contexts = new WeakMap<GPUCanvasContext, GPUCanvasConfiguration>();
      const current = new WeakMap<
        GPUQueue,
        { configuration: GPUCanvasConfiguration; texture: GPUTexture }
      >();
      const captures: Captures = { frames: [] };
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
            }
            return frame;
          }),
        );
      };
    },
    { key, probes },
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
    async waitFor(pixels: Frame["pixels"]) {
      await page.waitForFunction(
        ({ key, pixels }) => {
          const latest = (window as unknown as Record<string, Captures>)[key]
            ?.latest?.frame;
          return JSON.stringify(latest?.pixels) === JSON.stringify(pixels);
        },
        { key, pixels },
      );
    },
  };
};

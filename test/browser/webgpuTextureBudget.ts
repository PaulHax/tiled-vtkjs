import type { Page } from "playwright";

type SampledTextureLimits = {
  readonly adapter: number;
  readonly requested: number;
  readonly device: number;
};

/** Keep the live GPU backend and constrain just its advertised texture limit. */
export async function captureSampledTextureLimits(page: Page, fixed: boolean) {
  const key = "__sampledTextureLimits";
  await page.addInitScript(
    ({ fixed, key }) => {
      const name = "maxSampledTexturesPerShaderStage";
      const descriptor = Object.getOwnPropertyDescriptor(
        GPUSupportedLimits.prototype,
        name,
      );
      if (!descriptor?.get)
        throw new Error("Missing native WebGPU limit accessor");
      const nativeLimit = descriptor.get;
      if (fixed)
        Object.defineProperty(GPUSupportedLimits.prototype, name, {
          ...descriptor,
          get: () => 16,
        });
      const requestDevice = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = async function (options) {
        const requested = options?.requiredLimits?.[name] ?? 0;
        if (fixed && requested > 16)
          throw new DOMException(
            "The fixture adapter supports 16 sampled textures",
            "OperationError",
          );
        const device = await requestDevice.call(
          this,
          fixed
            ? {
                ...options,
                requiredLimits: { ...options?.requiredLimits, [name]: 16 },
              }
            : options,
        );
        const granted = nativeLimit.call(device.limits) as number;
        if (fixed && granted !== 16) {
          device.destroy();
          throw new Error(
            "The real fixture device did not grant exactly 16 sampled textures",
          );
        }
        Object.defineProperty(window, key, {
          configurable: true,
          value: {
            adapter: fixed ? 16 : nativeLimit.call(this.limits),
            requested,
            device: granted,
          },
        });
        return device;
      };
    },
    { fixed, key },
  );
  return () =>
    page.evaluate(
      (key) => (window as unknown as Record<string, SampledTextureLimits>)[key],
      key,
    );
}

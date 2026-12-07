import { expect, it } from "vitest";
import { deviceBudgets } from "./deviceBudgets";

const MiB = 1024 ** 2;

it.each([
  { cores: 16, memory: 32, storage: 512, fallback: false, cache: 1536, dpr: 2 },
  { cores: 8, memory: 8, storage: 128, fallback: false, cache: 768, dpr: 2 },
  { cores: 4, memory: 4, storage: 128, fallback: false, cache: 384, dpr: 1.5 },
  { cores: 16, memory: 32, storage: 512, fallback: true, cache: 128, dpr: 1 },
])(
  "derives fixed budgets from adapter facts and a $cores-core environment",
  ({ cores, memory, storage, fallback, cache, dpr }) => {
    const result = deviceBudgets(
      {
        isFallbackAdapter: fallback,
        maxStorageBufferBindingSize: storage * MiB,
      },
      {
        logicalProcessors: cores,
        memoryGiB: memory,
        canvasPixels: 1920 * 1080,
      },
    );
    expect(result.cacheBytes).toBe(cache * MiB);
    expect(result.maxPixelRatio).toBe(dpr);
  },
);

it("keeps a large canvas at its CSS resolution", () => {
  const result = deviceBudgets(
    { maxStorageBufferBindingSize: 512 * MiB },
    { logicalProcessors: 16, memoryGiB: 32, canvasPixels: 3840 * 2160 },
  );
  expect(result.maxPixelRatio).toBe(1);
});

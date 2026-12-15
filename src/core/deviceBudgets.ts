export type DeviceProfileInput = {
  readonly isFallbackAdapter?: boolean;
  readonly maxStorageBufferBindingSize: number;
};

export type DeviceEnvironment = {
  readonly logicalProcessors?: number;
  readonly memoryGiB?: number;
  readonly canvasPixels?: number;
};

export type DeviceBudgets = {
  readonly cacheBytes: number;
  readonly budgets: {
    readonly points: number;
    readonly splats: number;
    readonly triangles: number;
  };
  readonly maxPixelRatio: number;
};

const MiB = 1024 ** 2;

/** Use these limits while the GPU initializes. */
export const fallbackBudgets: DeviceBudgets["budgets"] = {
  points: 8_000_000,
  splats: 2_000_000,
  triangles: 4_000_000,
};

// The cache counts both packed CPU copies and GPU allocations.
const profiles: readonly DeviceBudgets[] = [
  {
    cacheBytes: 128 * MiB,
    budgets: { points: 1_000_000, splats: 250_000, triangles: 500_000 },
    maxPixelRatio: 1,
  },
  {
    cacheBytes: 384 * MiB,
    budgets: { points: 2_000_000, splats: 750_000, triangles: 2_000_000 },
    maxPixelRatio: 1.5,
  },
  {
    cacheBytes: 768 * MiB,
    budgets: { points: 4_000_000, splats: 1_500_000, triangles: 4_000_000 },
    maxPixelRatio: 2,
  },
  {
    cacheBytes: 1536 * MiB,
    budgets: { points: 8_000_000, splats: 3_000_000, triangles: 8_000_000 },
    maxPixelRatio: 2,
  },
];

export const framebufferPixelRatio = (canvasPixels: number): number => {
  const pixelLimit = 8_294_400;
  return Math.max(1, Math.sqrt(pixelLimit / Math.max(1, canvasPixels)));
};

export const deviceBudgets = (
  adapter: DeviceProfileInput,
  environment: DeviceEnvironment,
): DeviceBudgets => {
  if (adapter.isFallbackAdapter) return profiles[0]!;
  const cores = environment.logicalProcessors ?? 4;
  const memory = environment.memoryGiB;
  const storage = adapter.maxStorageBufferBindingSize;
  const profile =
    cores <= 4 || (memory !== undefined && memory <= 4)
      ? profiles[1]!
      : storage >= 512 * MiB &&
          cores >= 8 &&
          (memory === undefined || memory >= 8)
        ? profiles[3]!
        : profiles[2]!;
  const maxPixelRatio = Math.min(
    profile.maxPixelRatio,
    framebufferPixelRatio(environment.canvasPixels ?? 0),
  );
  return { ...profile, maxPixelRatio };
};

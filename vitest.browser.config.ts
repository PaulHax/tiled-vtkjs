import { defineConfig } from "vitest/config";

/** Build both targets first. Package imports resolve to dist and relative imports to source. */
export default defineConfig({
  test: {
    include: ["test/browser/**/*.spec.ts"],
    exclude: ["test/browser/**/*.perf.spec.ts"],
    fileParallelism: false,
    // Large clouds can take several seconds per frame in software.
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});

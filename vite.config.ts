import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",
  build: {
    lib: {
      entry: {
        index: "src/index.ts",
        core: "src/core/index.ts",
        webgpu: "src/webgpu/index.ts",
        scene: "src/scene/index.ts",
        surface: "src/surface/index.ts",
        "surface-webgpu": "src/surface/webgpu/index.ts",
        vector: "src/vector/index.ts",
        assets: "src/assets/index.ts",
        points: "src/points/index.ts",
        copcWorker: "src/points/copcWorker.ts",
        tiles3d: "src/tiles3d/index.ts",
      },
      formats: ["es"],
    },
    rollupOptions: {
      // Never bundle the vtk.js peer or the copc reader; consumers resolve them.
      external: [/^@kitware\/vtk\.js/, "copc"],
    },
    sourcemap: true,
  },
  test: {
    // The browser checks need a built example, a served fixture, and Chromium.
    // They have their own config and command so this suite stays a fast,
    // dependency-free unit run.
    exclude: ["**/node_modules/**", "**/dist/**", "test/browser/**"],
  },
});

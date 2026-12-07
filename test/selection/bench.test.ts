/**
 * Selection pass cost on the city at a fixed camera with every tile drawable.
 * Run with SELECTION_SPIKE_OUT set and
 * NODE_OPTIONS="--expose-gc --max-semi-space-size=512" so a scavenge does not
 * hide allocation during the measured passes.
 */

import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createSelectionEngine } from "../../src/core/stream/selectionEngine";
import { createTilesetTreeBuilder } from "../../src/tiles3d/selection/tilesetTree";
import { createTilesetTraversal } from "../../src/tiles3d/traversal";
import { cameraPaths } from "./paths";
import { syntheticCity } from "./tilesets";

const out = process.env.SELECTION_SPIKE_OUT;

const measure = (run: () => void, passes: number) => {
  const gc = (globalThis as { gc?: () => void }).gc;
  for (let i = 0; i < 50; i += 1) run();
  gc?.();
  const heap = process.memoryUsage().heapUsed;
  const started = performance.now();
  for (let i = 0; i < passes; i += 1) run();
  const ms = (performance.now() - started) / passes;
  const bytes = (process.memoryUsage().heapUsed - heap) / passes;
  return { ms, bytesPerPass: gc ? bytes : null };
};

describe.runIf(out)("selection pass cost", () => {
  it(
    "measures the current traversal and the engine",
    { timeout: 600_000 },
    () => {
      const city = syntheticCity();
      const paths = cameraPaths({ focus: city.focus, size: city.size });
      const cameras = {
        overview: paths.find((p) => p.name === "zoom-in")!.cameras[0]!,
        street: paths.find((p) => p.name === "zoom-in")!.cameras.at(-1)!,
        pan: paths.find((p) => p.name === "pan")!.cameras[700]!,
      };
      const results: Record<string, unknown>[] = [];
      for (const [name, camera] of Object.entries(cameras)) {
        const traverse = createTilesetTraversal();
        let readinessCalls = 0;
        const current = measure(() => {
          traverse({
            root: city.traversalRoot,
            camera,
            maximumScreenSpaceErrorPx: 16,
            modelMatrix: city.modelMatrix,
            readiness: () => {
              readinessCalls += 1;
              return "submitted";
            },
          });
        }, 300);
        readinessCalls = 0;
        traverse({
          root: city.traversalRoot,
          camera,
          maximumScreenSpaceErrorPx: 16,
          modelMatrix: city.modelMatrix,
          readiness: () => {
            readinessCalls += 1;
            return "submitted";
          },
        });
        const tree = createTilesetTreeBuilder()({ root: city.root });
        const engines = {
          depthFirst: createSelectionEngine({
            trees: [{ root: tree.root }],
            errorTargetPx: 16,
            contentState: () => "ready",
          }),
          bestFirst: createSelectionEngine({
            trees: [{ root: tree.root }],
            errorTargetPx: 16,
            bestFirst: true,
            contentState: () => "ready",
          }),
        };
        const row: Record<string, unknown> = {
          camera: name,
          current: { ...current, readinessCallsPerPass: readinessCalls },
        };
        for (const [mode, engine] of Object.entries(engines)) {
          let frame = 0;
          const cost = measure(() => {
            engine.invalidate();
            engine.update(camera, frame++);
          }, 2000);
          row[mode] = {
            ...cost,
            nodesVisited: engine.stats.lastNodesVisited,
            displayed: engine.displayed.size,
          };
        }
        results.push(row);
        console.log(JSON.stringify(row));
      }
      writeFileSync(`${out}/bench.json`, JSON.stringify(results, null, 1));
      expect(results).toHaveLength(3);
    },
  );
});

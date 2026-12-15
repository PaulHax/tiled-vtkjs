import { expect, it } from "vitest";

import { createDrawableCut, createEngineAlgorithm } from "./engineAlgorithm";
import { cameraPaths } from "./paths";
import { DEFAULT_NETWORK, pathGeometry, simulate } from "./simulate";
import { syntheticCity } from "./tilesets";

const randomSeeds = [1, 3, 17];
const requestLimits = [8, 16, 25];
const tileTree = syntheticCity();
const scenarios = {
  tileset: tileTree,
  errorTargetPx: 16,
  cacheBytes: 512 * 1024 * 1024,
  uploadFrames: 1,
};
const budgetClass = { maxCount: 2_000_000, maxTriangles: 4_000_000 };

it.each(cameraPaths(tileTree))(
  "covers the entire $name route",
  { timeout: 240_000 },
  (filePath) => {
    const shape = pathGeometry(
      tileTree,
      filePath,
      scenarios.errorTargetPx,
      createDrawableCut(scenarios, budgetClass),
    );
    const violations = requestLimits.flatMap((concurrency) =>
      randomSeeds.flatMap((randomSeed) => {
        const { holeEvents, rootOnlyFrames, regressionEvents } = simulate({
          ...scenarios,
          geometry: shape,
          path: filePath,
          algorithm: createEngineAlgorithm(scenarios, {
            progressive: true,
            budgetGroup: budgetClass,
          }),
          seed: randomSeed,
          network: { ...DEFAULT_NETWORK, concurrency },
          unwantedGraceFrames: 60,
        });
        return holeEvents !== 0 || rootOnlyFrames !== 0 || regressionEvents > 3
          ? [
              {
                seed: randomSeed,
                concurrency,
                holeEvents,
                rootOnlyFrames,
                regressionEvents,
              },
            ]
          : [];
      }),
    );
    expect(violations).toEqual([]);
  },
);

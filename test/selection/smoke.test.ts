import { describe, expect, it } from "vitest";

import { createCurrentAlgorithm } from "./currentAlgorithm";
import { createEngineAlgorithm } from "./engineAlgorithm";
import { cameraPaths } from "./paths";
import { pathGeometry, simulate } from "./simulate";
import { generatedFixture, implicitFixture, syntheticCity } from "./tilesets";

const TARGET = 16;

describe("selection simulator", () => {
  it.each([
    ["generated", generatedFixture],
    ["implicit", implicitFixture],
  ] as const)("runs both algorithms on the %s fixture", (_, make) => {
    const tileset = make();
    const paths = cameraPaths({
      focus: tileset.focus,
      size: tileset.size,
      settleFrames: 120,
      tailFrames: 120,
    });
    for (const path of paths) {
      const geometry = pathGeometry(tileset, path, TARGET);
      for (const make of [createCurrentAlgorithm, createEngineAlgorithm]) {
        const metrics = simulate({
          tileset,
          path,
          geometry,
          algorithm: make({
            tileset,
            errorTargetPx: TARGET,
            cacheBytes: 256e6,
            uploadFrames: 1,
          }),
          errorTargetPx: TARGET,
          seed: 1,
        });
        expect(metrics.framesToCovered).not.toBeNull();
      }
    }
  });

  it("builds a city of a few thousand tiles", () => {
    const city = syntheticCity();
    let bytes = 0;
    for (const size of city.bytes.values()) bytes += size;
    console.log("city tiles", city.tileById.size, "content bytes", bytes);
    expect(city.tileById.size).toBeGreaterThan(2000);
  });
});

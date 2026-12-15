/** Compare draw and request hashes by frame and tally readiness checks per node. */

import { createHash } from "node:crypto";
import { expect, it } from "vitest";

import {
  createEngineAlgorithm,
  type EngineAlgorithmOptions,
} from "./engineAlgorithm";
import { cameraPaths } from "./paths";
import { pathGeometry, simulate } from "./simulate";
import { generatedFixture, implicitFixture } from "./tilesets";

const TARGET_VIEW = 16;

const configs: Record<string, EngineAlgorithmOptions> = {
  replace: {},
  progressive: { progressive: true },
  budget: { budgetGroup: { maxCount: 60_000, maxNodes: 4, hysteresis: 0.1 } },
};

const samples = { generated: generatedFixture, implicit: implicitFixture };

const CHECKSUMS: Record<string, string> = {
  "generated/replace":
    "f6a0c0efc3339beb34d0e027c4cdf22c0715dedcc7790b628266973afd5ecb53",
  "generated/progressive":
    "5c87c3249e632d72d04ee3da78e4ad18fbd9c763f2853beea7ae577a460f034c",
  "generated/budget":
    "115dd779eb2a613fd31f96d7be0e1d5144ae5daafc1b8b4eea47a8fd809d6c06",
  "implicit/replace":
    "ca2f1bd391d2de680e0e55f060475653844f9d55530ceccc0f9568ac82181517",
  "implicit/progressive":
    "dd874b42794e6e2c219465a1f520a5f661edeae0e2b5cc30cb2bff9c3362ec8e",
  "implicit/budget":
    "ca2f1bd391d2de680e0e55f060475653844f9d55530ceccc0f9568ac82181517",
};

const examples = (Object.keys(samples) as (keyof typeof samples)[]).flatMap(
  (sample) =>
    Object.keys(configs).map(
      (configuration) => [sample, configuration] as const,
    ),
);

it.each(examples)(
  "%s with %s queries each node at most once per pass",
  (sample, configuration) => {
    const tileTree = samples[sample]();
    const pathList = cameraPaths({
      focus: tileTree.focus,
      size: tileTree.size,
      settleFrames: 120,
      tailFrames: 120,
    });
    const checksum = createHash("sha256");
    let duplicates = 0;
    let lookups = 0;
    for (const filePath of pathList) {
      const shape = pathGeometry(tileTree, filePath, TARGET_VIEW);
      const queried = new Set<string>();
      let pass = -1;
      const strategy = createEngineAlgorithm(
        {
          tileset: tileTree,
          errorTargetPx: TARGET_VIEW,
          cacheBytes: 24e6,
          uploadFrames: 2,
        },
        {
          ...configs[configuration],
          onContentState(keyName) {
            const active = strategy.engine.stats.passes;
            if (active !== pass) {
              pass = active;
              queried.clear();
            }
            lookups += 1;
            if (queried.has(keyName)) duplicates += 1;
            queried.add(keyName);
          },
        },
      );
      simulate({
        tileset: tileTree,
        path: filePath,
        geometry: shape,
        algorithm: strategy,
        errorTargetPx: TARGET_VIEW,
        seed: 3,
        onFrame(frameState, visible) {
          checksum.update(
            `${filePath.name}:${frameState}:${[...visible].sort().join()}\n`,
          );
        },
        trace({ frame: frameState, queued, started }) {
          checksum.update(`${frameState}:${queued.join()}|${started.join()}\n`);
        },
      });
    }
    expect(lookups).toBeGreaterThan(0);
    expect(duplicates).toBe(0);
    expect(checksum.digest("hex")).toBe(
      CHECKSUMS[`${sample}/${configuration}`],
    );
  },
);

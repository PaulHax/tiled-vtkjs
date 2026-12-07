import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SelectedNode } from "../../src/core/stream/selectionEngine";
import { createCurrentAlgorithm } from "./currentAlgorithm";
import { createEngineAlgorithm } from "./engineAlgorithm";
import { cameraPaths } from "./paths";
import { referenceTraversal } from "./referenceTraversal.mjs";
import { DEFAULT_NETWORK, pathGeometry, simulate } from "./simulate";
import { syntheticCity } from "./tilesets";

const evidence = process.env.SELECTION_GATE_OUT;
const geometryFirst = (a: SelectedNode, b: SelectedNode) =>
  a.belowDisplayed - b.belowDisplayed ||
  Number(b.leaf) - Number(a.leaf) ||
  b.node.bytes - a.node.bytes ||
  b.error - a.error ||
  a.centerOffset - b.centerOffset;

const coarseFirst = (a: SelectedNode, b: SelectedNode) =>
  a.belowDisplayed - b.belowDisplayed ||
  Number(b.inFrustum) - Number(a.inFrustum) ||
  b.error - a.error ||
  a.centerOffset - b.centerOffset;

it.runIf(evidence)(
  "records gate G1 for zoom and pan at two slot limits",
  { timeout: 600_000 },
  async () => {
    const tileset = syntheticCity();
    const setup = {
      tileset,
      errorTargetPx: 16,
      cacheBytes: 512 * 1024 * 1024,
      uploadFrames: 1,
    };
    const reference = await referenceTraversal();
    const results = [];
    for (const path of cameraPaths(tileset).filter(
      ({ name }) => name === "pan" || name === "zoom-in",
    )) {
      const geometry = pathGeometry(tileset, path, setup.errorTargetPx);
      for (const seed of [1, 2, 3]) {
        for (const concurrency of [8, 16, 25]) {
          const algorithms =
            concurrency === 25
              ? [
                  createEngineAlgorithm(setup, {
                    name: "B-25",
                    requests: "all",
                  }),
                  reference(setup, geometry),
                ]
              : [
                  createCurrentAlgorithm(setup, { name: "A" }),
                  createEngineAlgorithm(setup, {
                    name: "B-all",
                    requests: "all",
                  }),
                  createEngineAlgorithm(setup, {
                    name: "B-skip",
                    requests: "skip",
                  }),
                  createEngineAlgorithm(setup, {
                    name: "B-depth-first",
                    requests: "skip",
                    rank: coarseFirst,
                  }),
                  createEngineAlgorithm(setup, {
                    name: "B-cover-first",
                    requests: "skip",
                    rank: geometryFirst,
                  }),
                ];
          for (const algorithm of algorithms) {
            const row = simulate({
              tileset,
              geometry,
              path,
              algorithm,
              seed,
              errorTargetPx: setup.errorTargetPx,
              network: { ...DEFAULT_NETWORK, concurrency },
              unwantedGraceFrames:
                algorithm.name === "B-depth-first" ||
                algorithm.name === "3DTilesRendererJS"
                  ? 60
                  : 0,
            });
            results.push({ seed, concurrency, ...row });
            console.log(
              path.name,
              concurrency,
              seed,
              algorithm.name,
              row.framesToIdeal,
              row.regressionEvents,
              row.holeEvents,
              row.rootOnlyFrames,
            );
          }
        }
      }
    }
    mkdirSync(evidence!, { recursive: true });
    writeFileSync(
      join(evidence!, "g1-selection.json"),
      JSON.stringify(results, null, 2),
    );
    expect(results).toHaveLength(72);
  },
);

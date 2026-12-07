import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SelectedNode } from "../../src/core/stream/selectionEngine";
import { createCurrentAlgorithm } from "./currentAlgorithm";
import { createEngineAlgorithm } from "./engineAlgorithm";
import { cameraPaths } from "./paths";
import { referenceTraversal } from "./referenceTraversal.mjs";
import {
  DEFAULT_NETWORK,
  pathGeometry,
  simulate,
  type RunMetrics,
} from "./simulate";
import { syntheticCity } from "./tilesets";

const evidence = process.env.SELECTION_GATE_OUT;
const seeds = [1, 2, 3] as const;
const slots = [8, 16, 25] as const;

type GateRun = RunMetrics & { seed: number; concurrency: number };

const mean = (runs: readonly GateRun[], metric: keyof RunMetrics) => {
  const values = runs.map((run) => run[metric]);
  return values.every((value): value is number => typeof value === "number")
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
};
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
  "checks revised gate G1 at 8, 16 and 25 slots",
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
    const results: GateRun[] = [];
    for (const path of cameraPaths(tileset).filter(
      ({ name }) => name === "pan" || name === "zoom-in",
    )) {
      const geometry = pathGeometry(tileset, path, setup.errorTargetPx);
      for (const seed of seeds) {
        for (const concurrency of slots) {
          const algorithms = [
            createCurrentAlgorithm(setup, { name: "A" }),
            createEngineAlgorithm(setup, { name: "B-skip", requests: "skip" }),
            reference(setup, geometry),
            ...(concurrency === 25
              ? [
                  createEngineAlgorithm(setup, {
                    name: "B-25",
                    requests: "all",
                  }),
                ]
              : [
                  createEngineAlgorithm(setup, {
                    name: "B-all",
                    requests: "all",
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
                ]),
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
              row.deficitIntegral,
              row.bytesFetched,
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
    expect(results).toHaveLength(96);
    const group = (path: string, concurrency: number, algorithm: string) => {
      const runs = results.filter(
        (run) =>
          run.path === path &&
          run.concurrency === concurrency &&
          run.algorithm === algorithm,
      );
      expect(runs.map((run) => run.seed)).toEqual(seeds);
      return runs;
    };
    for (const concurrency of slots) {
      const candidate = group("zoom-in", concurrency, "B-skip");
      const current = group("zoom-in", concurrency, "A");
      const referenceZoom = group("zoom-in", concurrency, "3DTilesRendererJS");
      for (const metric of [
        "framesToIdeal",
        "deficitIntegral",
        "bytesFetched",
      ] as const) {
        const engine = mean(candidate, metric);
        const old = mean(current, metric);
        const peer = mean(referenceZoom, metric);
        const label = `zoom-in at ${concurrency} slots, ${metric}`;
        console.log(label, {
          candidate: engine,
          current: old,
          reference: peer,
          penaltyAgainstCurrent:
            engine !== null && old !== null ? engine - old : null,
        });
        if (metric === "bytesFetched") continue;
        expect.soft(engine, label).not.toBeNull();
        expect.soft(peer, label).not.toBeNull();
        if (engine !== null && peer !== null) {
          expect.soft(engine, label).toBeLessThanOrEqual(peer * 1.15);
        }
      }

      const pan = group("pan", concurrency, "B-skip");
      const panDeficit = mean(pan, "deficitIntegral")!;
      const currentPanDeficit = mean(
        group("pan", concurrency, "A"),
        "deficitIntegral",
      )!;
      console.log(`pan at ${concurrency} slots, deficitIntegral`, {
        candidate: panDeficit,
        current: currentPanDeficit,
      });
      expect
        .soft(panDeficit, `pan at ${concurrency} slots`)
        .toBeLessThanOrEqual(currentPanDeficit);
      for (const row of [...candidate, ...pan]) {
        const scenario = `${row.path} at ${concurrency} slots, seed ${row.seed}`;
        expect.soft(row.holeEvents, scenario).toBe(0);
        expect.soft(row.rootOnlyFrames, scenario).toBe(0);
        expect.soft(row.regressionEvents, scenario).toBeLessThanOrEqual(3);
      }
    }
  },
);

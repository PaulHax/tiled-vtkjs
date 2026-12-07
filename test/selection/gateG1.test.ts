import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createCurrentAlgorithm } from "./currentAlgorithm";
import { createDrawableCut, createEngineAlgorithm } from "./engineAlgorithm";
import { pairedRatios, type GateRun } from "./overnightGate";
import { cameraPaths } from "./paths";
import { referenceTraversal } from "./referenceTraversal.mjs";
import { DEFAULT_NETWORK, pathGeometry, simulate } from "./simulate";
import { syntheticCity } from "./tilesets";

const evidence = process.env.SELECTION_GATE_OUT;
const seeds = Array.from({ length: 30 }, (_, index) => index + 1);
const slots = [8, 16, 25] as const;
const invariantSeeds = evidence ? seeds : [1, 3, 17];
const tileset = syntheticCity();
const paths = cameraPaths(tileset);
const setup = {
  tileset,
  errorTargetPx: 16,
  cacheBytes: 512 * 1024 * 1024,
  uploadFrames: 1,
};
const budgetGroup = { maxCount: 2_000_000, maxTriangles: 4_000_000 };
const production = () =>
  createEngineAlgorithm(setup, {
    name: "B-all",
    progressive: true,
    budgetGroup,
  });

const write = (name: string, value: unknown) => {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, name), JSON.stringify(value, null, 2));
};

it.each(paths)(
  "preserves production selection coverage on $name",
  { timeout: 240_000 },
  (path) => {
    const geometry = pathGeometry(
      tileset,
      path,
      setup.errorTargetPx,
      createDrawableCut(setup, budgetGroup),
    );
    const results: GateRun[] = [];
    for (const concurrency of slots) {
      for (const seed of invariantSeeds) {
        results.push({
          seed,
          concurrency,
          ...simulate({
            ...setup,
            geometry,
            path,
            algorithm: production(),
            seed,
            network: { ...DEFAULT_NETWORK, concurrency },
            unwantedGraceFrames: 60,
          }),
        });
      }
    }
    write("production-" + path.name + ".json", results);
    const violations = results
      .filter(
        (row) =>
          row.holeEvents !== 0 ||
          row.rootOnlyFrames !== 0 ||
          row.regressionEvents > 3,
      )
      .map(
        ({
          seed,
          concurrency,
          holeEvents,
          rootOnlyFrames,
          regressionEvents,
        }) => ({
          seed,
          concurrency,
          holeEvents,
          rootOnlyFrames,
          regressionEvents,
        }),
      );
    expect(results).toHaveLength(invariantSeeds.length * slots.length);
    expect(violations).toEqual([]);
  },
);

it.runIf(evidence)(
  "records paired selection costs against the reference and current traversal",
  { timeout: 600_000 },
  async () => {
    const reference = await referenceTraversal();
    const results: GateRun[] = [];
    const comparisonPaths = paths.filter(
      ({ name }) => name === "pan" || name === "zoom-in",
    );
    for (const path of comparisonPaths) {
      const geometry = pathGeometry(tileset, path, setup.errorTargetPx);
      for (const concurrency of slots) {
        for (const seed of seeds) {
          for (const algorithm of [
            createCurrentAlgorithm(setup, { name: "A" }),
            reference(setup, geometry),
            production(),
          ]) {
            results.push({
              seed,
              concurrency,
              ...simulate({
                ...setup,
                geometry,
                path,
                algorithm,
                seed,
                network: { ...DEFAULT_NETWORK, concurrency },
                unwantedGraceFrames: algorithm.name === "A" ? 0 : 60,
              }),
            });
          }
        }
        write("g1-selection.json", results);
      }
    }
    const distributions = comparisonPaths.flatMap(({ name }) =>
      slots.map((concurrency) => {
        const group = (algorithm: string) =>
          results.filter(
            (run) =>
              run.path === name &&
              run.concurrency === concurrency &&
              run.algorithm === algorithm,
          );
        const runs = group("B-all");
        const peer = group("3DTilesRendererJS");
        const currentBySeed = new Map(group("A").map((run) => [run.seed, run]));
        const againstA = Object.fromEntries(
          (["framesToIdeal", "deficitIntegral", "bytesFetched"] as const).map(
            (metric) => {
              const deltas = runs.flatMap((candidate) => {
                const current = currentBySeed.get(candidate.seed)![metric];
                const value = candidate[metric];
                return value === null || current === null
                  ? []
                  : [value - current];
              });
              return [
                metric,
                {
                  pairs: deltas.length,
                  meanDelta: deltas.length
                    ? deltas.reduce((a, b) => a + b) / deltas.length
                    : null,
                },
              ];
            },
          ),
        );
        return {
          path: name,
          concurrency,
          frames: pairedRatios(runs, peer, "framesToIdeal"),
          deficit: pairedRatios(runs, peer, "deficitIntegral"),
          againstA,
        };
      }),
    );
    write("g1-distributions.json", {
      schedule: "B-all",
      budgetGroup,
      distributions,
    });
    expect(results).toHaveLength(
      comparisonPaths.length * slots.length * seeds.length * 3,
    );
  },
);

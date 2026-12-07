import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createCurrentAlgorithm } from "./currentAlgorithm";
import { createEngineAlgorithm } from "./engineAlgorithm";
import { pairedRatios, type GateRun } from "./overnightGate";
import { cameraPaths } from "./paths";
import { referenceTraversal } from "./referenceTraversal.mjs";
import {
  DEFAULT_NETWORK,
  pathGeometry,
  simulate,
  type FrameTrace,
  type RegressionTrace,
} from "./simulate";
import { syntheticCity } from "./tilesets";

const evidence = process.env.SELECTION_GATE_OUT;
const seeds = Array.from({ length: 30 }, (_, index) => index + 1);
const slots = [8, 16, 25] as const;
const schedules = ["all", "skip", "adaptive"] as const;
const nameOf = (schedule: string) => "B-" + schedule;

it.runIf(evidence)(
  "records paired selection distributions and checks the display invariants",
  { timeout: 600_000 },
  async () => {
    const write = (name: string, value: unknown) =>
      writeFileSync(join(evidence!, name), JSON.stringify(value, null, 2));
    mkdirSync(evidence!, { recursive: true });
    const tileset = syntheticCity();
    const setup = {
      tileset,
      errorTargetPx: 16,
      cacheBytes: 512 * 1024 * 1024,
      uploadFrames: 1,
    };
    const reference = await referenceTraversal();
    const results: GateRun[] = [];
    const regressions: (RegressionTrace & {
      readonly algorithm: string;
      readonly path: string;
      readonly concurrency: number;
      readonly seed: number;
    })[] = [];
    const paths = cameraPaths(tileset).filter(
      ({ name }) => name === "pan" || name === "zoom-in",
    );
    for (const path of paths) {
      const geometry = pathGeometry(tileset, path, setup.errorTargetPx);
      for (const concurrency of slots) {
        for (const seed of seeds) {
          const algorithms = [
            createCurrentAlgorithm(setup, { name: "A" }),
            reference(setup, geometry),
            ...schedules.map((requests) =>
              createEngineAlgorithm(setup, {
                name: nameOf(requests),
                requests,
              }),
            ),
          ];
          for (const algorithm of algorithms) {
            const collectTrace =
              path.name === "zoom-in" &&
              algorithm.name === "B-skip" &&
              ((concurrency === 16 && (seed === 2 || seed === 3)) ||
                (concurrency === 25 && seed === 3));
            const trace: FrameTrace[] = [];
            const row = simulate({
              tileset,
              geometry,
              path,
              algorithm,
              seed,
              errorTargetPx: setup.errorTargetPx,
              network: { ...DEFAULT_NETWORK, concurrency },
              unwantedGraceFrames:
                algorithm.name === "3DTilesRendererJS" ? 60 : 0,
              ...(collectTrace ? { trace: (frame) => trace.push(frame) } : {}),
              ...(algorithm.name.startsWith("B-")
                ? {
                    onRegression: (event) =>
                      regressions.push({
                        ...event,
                        algorithm: algorithm.name,
                        path: path.name,
                        concurrency,
                        seed,
                      }),
                  }
                : {}),
            });
            results.push({ seed, concurrency, ...row });
            if (collectTrace) {
              write("g1-trace-" + concurrency + "-" + seed + ".json", {
                motionStart: path.motionStart,
                motionEnd: path.motionEnd,
                trace,
              });
            }
          }
        }
        write("g1-selection.json", results);
        console.log(
          path.name,
          concurrency,
          "slots",
          results.length,
          "rows recorded",
        );
      }
    }
    write("g1-regressions.json", regressions);
    expect(results).toHaveLength(
      paths.length * slots.length * seeds.length * 5,
    );
    const group = (path: string, concurrency: number, algorithm: string) =>
      results.filter(
        (run) =>
          run.path === path &&
          run.concurrency === concurrency &&
          run.algorithm === algorithm,
      );

    const summary = schedules.map((schedule) => {
      const algorithm = nameOf(schedule);
      const violations = results.filter(
        (row) =>
          row.algorithm === algorithm &&
          (row.holeEvents !== 0 ||
            row.rootOnlyFrames !== 0 ||
            row.regressionEvents > 3),
      );
      const distributions = paths.flatMap(({ name }) =>
        slots.map((concurrency) => {
          const runs = group(name, concurrency, algorithm);
          const peer = group(name, concurrency, "3DTilesRendererJS");
          const current = group(name, concurrency, "A");
          const mean = (
            rows: GateRun[],
            metric: "framesToIdeal" | "deficitIntegral" | "bytesFetched",
          ) => {
            const values = rows.map((row) => row[metric]);
            return values.some((value) => value === null)
              ? null
              : values.reduce<number>((sum, value) => sum + value!, 0) /
                  values.length;
          };
          const againstA = Object.fromEntries(
            (["framesToIdeal", "deficitIntegral", "bytesFetched"] as const).map(
              (metric) => {
                const candidate = mean(runs, metric);
                const old = mean(current, metric);
                const delta =
                  candidate === null || old === null ? null : candidate - old;
                return [metric, { candidate, current: old, delta }];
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
      const zoomMedians = distributions
        .filter(({ path }) => path === "zoom-in")
        .map(({ deficit }) => deficit.median);
      const medianDeficitRatio = zoomMedians.some(
        (value) => typeof value !== "number",
      )
        ? Infinity
        : Number(zoomMedians.sort((a, b) => Number(a) - Number(b))[1]);
      return { schedule, medianDeficitRatio, violations, distributions };
    });
    const chosen = summary
      .filter(({ violations }) => violations.length === 0)
      .sort((a, b) => a.medianDeficitRatio - b.medianDeficitRatio)[0];
    write("g1-distributions.json", {
      chosen: chosen?.schedule ?? null,
      schedules: summary,
    });
    console.log(
      JSON.stringify(
        summary.map(({ schedule, medianDeficitRatio, violations }) => ({
          schedule,
          medianDeficitRatio,
          violations: violations.length,
        })),
      ),
    );
    expect(
      chosen?.schedule,
      "No schedule met all display invariants",
    ).toBeDefined();
  },
);

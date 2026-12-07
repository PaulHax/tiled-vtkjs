/**
 * Side-by-side runs of the current selection and the selection engine.
 * Set SELECTION_SPIKE_OUT to a directory to run the full matrix and write
 * `results.json` there; SELECTION_SPIKE_PATHS filters paths by name.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { AlgorithmSetup, SimAlgorithm } from "./algorithm";
import { createCurrentAlgorithm } from "./currentAlgorithm";
import { createEngineAlgorithm } from "./engineAlgorithm";
import { cameraPaths, closeOrbitPath, qualityTrace } from "./paths";
import {
  DEFAULT_NETWORK,
  pathGeometry,
  simulate,
  type RunMetrics,
} from "./simulate";
import { syntheticCity } from "./tilesets";

const out = process.env.SELECTION_SPIKE_OUT;
const only = process.env.SELECTION_SPIKE_PATHS?.split(",");
const TARGET = 16;
const MB = 1024 * 1024;

type Variant = {
  readonly name: string;
  readonly make: (setup: AlgorithmSetup) => SimAlgorithm;
  readonly quality?: boolean;
};

const variants: readonly Variant[] = [
  { name: "A", make: (s) => createCurrentAlgorithm(s, { name: "A" }) },
  {
    name: "A-quality",
    make: (s) => createCurrentAlgorithm(s, { name: "A-quality" }),
    quality: true,
  },
  { name: "B", make: (s) => createEngineAlgorithm(s, { name: "B" }) },
  {
    name: "B-all",
    make: (s) => createEngineAlgorithm(s, { name: "B-all", requests: "all" }),
  },
  {
    name: "B-skip",
    make: (s) => createEngineAlgorithm(s, { name: "B-skip", requests: "skip" }),
  },
];

describe.runIf(out)("selection comparison", () => {
  it("runs the city matrix", { timeout: 3_600_000 }, () => {
    const city = syntheticCity();
    const paths = cameraPaths({ focus: city.focus, size: city.size }).filter(
      (path) => !only || only.includes(path.name),
    );
    const results: (RunMetrics & {
      readonly cacheMB: number;
      readonly seed: number;
      readonly concurrency: number;
    })[] = [];
    for (const path of paths) {
      const geometry = pathGeometry(city, path, TARGET);
      const quality = qualityTrace(path);
      for (const cacheMB of [512, 48])
        for (const seed of cacheMB === 512 ? [1, 2, 3] : [1])
          for (const variant of variants) {
            const started = performance.now();
            const metrics = simulate({
              tileset: city,
              path,
              geometry,
              algorithm: variant.make({
                tileset: city,
                errorTargetPx: TARGET,
                cacheBytes: cacheMB * MB,
                uploadFrames: 1,
              }),
              errorTargetPx: TARGET,
              seed,
              ...(variant.quality ? { quality } : {}),
            });
            results.push({
              ...metrics,
              cacheMB,
              seed,
              concurrency: DEFAULT_NETWORK.concurrency,
            });
            console.log(
              path.name,
              variant.name,
              cacheMB,
              seed,
              JSON.stringify(metrics),
              `${Math.round(performance.now() - started)}ms`,
            );
          }
    }
    mkdirSync(out!, { recursive: true });
    writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 1));
    expect(results.length).toBeGreaterThan(0);
  });

  it(
    "sweeps request concurrency on the zoom-in",
    { timeout: 3_600_000 },
    () => {
      const city = syntheticCity();
      const path = cameraPaths({ focus: city.focus, size: city.size }).find(
        (p) => p.name === "zoom-in",
      )!;
      const geometry = pathGeometry(city, path, TARGET);
      const results: Record<string, unknown>[] = [];
      for (const concurrency of [2, 8, 16])
        for (const variant of variants.filter((v) => !v.quality))
          for (const seed of [1, 2, 3]) {
            const metrics = simulate({
              tileset: city,
              path,
              geometry,
              algorithm: variant.make({
                tileset: city,
                errorTargetPx: TARGET,
                cacheBytes: 512 * MB,
                uploadFrames: 1,
              }),
              errorTargetPx: TARGET,
              seed,
              network: { ...DEFAULT_NETWORK, concurrency },
            });
            results.push({ ...metrics, concurrency, seed });
            console.log(
              concurrency,
              variant.name,
              seed,
              metrics.framesToIdeal,
              metrics.deficitIntegral,
              metrics.bytesFetched,
            );
          }
      mkdirSync(out!, { recursive: true });
      writeFileSync(
        `${out}/concurrency.json`,
        JSON.stringify(results, null, 1),
      );
    },
  );

  it(
    "orbits a little at a settled close view with splat publication",
    { timeout: 3_600_000 },
    () => {
      const city = syntheticCity();
      const results: Record<string, unknown>[] = [];
      for (const degrees of [10, 30, 60]) {
        const path = closeOrbitPath({
          focus: city.focus,
          size: city.size,
          degrees,
        });
        const geometry = pathGeometry(city, path, TARGET);
        for (const publishFrames of [8, 20])
          for (const seed of [1, 2, 3, 4, 5]) {
            const setup = {
              tileset: city,
              errorTargetPx: TARGET,
              cacheBytes: 512 * MB,
              uploadFrames: 1,
            };
            for (const algorithm of [
              createCurrentAlgorithm(setup, {
                name: "A-splat",
                splat: { publishFrames },
              }),
              createEngineAlgorithm(setup, { name: "B-splat", publishFrames }),
              createEngineAlgorithm(setup, {
                name: "B-all-splat",
                publishFrames,
                requests: "all",
              }),
            ]) {
              const metrics = simulate({
                tileset: city,
                path,
                geometry,
                algorithm,
                errorTargetPx: TARGET,
                seed,
              });
              results.push({ ...metrics, degrees, publishFrames, seed });
              console.log(
                degrees,
                publishFrames,
                seed,
                algorithm.name,
                metrics.rootOnlyFrames,
                metrics.maxDepthDrop,
                metrics.regressionEvents,
                metrics.holeEvents,
              );
            }
          }
      }
      mkdirSync(out!, { recursive: true });
      writeFileSync(
        `${out}/close-orbit.json`,
        JSON.stringify(results, null, 1),
      );
    },
  );
});

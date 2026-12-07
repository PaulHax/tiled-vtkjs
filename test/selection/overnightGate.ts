import type { RunMetrics } from "./simulate";

export type GateRun = RunMetrics & { seed: number; concurrency: number };
export type GateMetric = "framesToIdeal" | "deficitIntegral";

const quantile = (ordered: readonly number[], fraction: number) => {
  const position = (ordered.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return ordered[low]! + (ordered[high]! - ordered[low]!) * (position - low);
};

export const pairedRatios = (
  candidate: readonly GateRun[],
  reference: readonly GateRun[],
  metric: GateMetric,
) => {
  const pairs = candidate.map((row, index) => {
    const peer = reference[index]!;
    if (row.seed !== peer.seed) throw new Error("Unpaired simulation seeds");
    const numerator = row[metric];
    const denominator = peer[metric];
    const ratio =
      numerator === null || denominator === null
        ? null
        : denominator > 0
          ? numerator / denominator
          : numerator === 0
            ? 1
            : Infinity;
    return { seed: row.seed, numerator, denominator, ratio };
  });
  const observed = pairs
    .filter((pair) => pair.ratio !== null)
    // Infinity sorts past every finite ratio, including another Infinity.
    .sort((a, b) => Number(a.ratio! > b.ratio!) - Number(a.ratio! < b.ratio!));
  const finite = observed.filter((pair) => Number.isFinite(pair.ratio));
  const values = finite.map(({ ratio }) => ratio!);
  const q = (fraction: number) => {
    if (!observed.length) return null;
    const rank = (observed.length - 1) * fraction;
    return Math.ceil(rank) < values.length
      ? quantile(
          observed.map(({ ratio }) => ratio!),
          fraction,
        )
      : "infinity";
  };
  const worst = observed.at(-1);
  return {
    q1: q(0.25),
    median: q(0.5),
    q3: q(0.75),
    worst: worst
      ? {
          ...worst,
          ratio: Number.isFinite(worst.ratio) ? worst.ratio : "infinity",
        }
      : null,
    unpairedCut: pairs.filter((pair) => pair.ratio === null),
  };
};

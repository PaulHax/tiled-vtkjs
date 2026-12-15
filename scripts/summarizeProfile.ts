#!/usr/bin/env node
import { readFileSync } from "node:fs";

type CpuNode = {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
};
type CpuProfile = {
  nodes: CpuNode[];
  samples: number[];
  timeDeltas?: number[];
  startTime: number;
  endTime: number;
};

const [path, rowsArgument = "30"] = process.argv.slice(2);
if (!path) {
  console.error("usage: summarizeProfile.ts <file.cpuprofile> [rows]");
  process.exit(2);
}
const rows = Number(rowsArgument);
const profile: CpuProfile = JSON.parse(readFileSync(path, "utf8"));

const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
const parentById = new Map<number, number>();
for (const node of profile.nodes) {
  for (const child of node.children ?? []) parentById.set(child, node.id);
}
const frameLabel = (node: CpuNode | undefined) => {
  if (!node) throw new Error("Profile node not found");
  const { functionName, url, lineNumber } = node.callFrame;
  const file = url ? url.slice(url.lastIndexOf("/") + 1) : "";
  return `${functionName || "(anonymous)"} ${file}:${lineNumber + 1}`;
};

const exclusiveMs = new Map<string, number>();
const inclusiveMs = new Map<string, number>();
const deltas = profile.timeDeltas ?? [];
profile.samples.forEach((id, index) => {
  const ms = (deltas[index + 1] ?? 0) / 1000;
  const leaf = frameLabel(nodes.get(id));
  exclusiveMs.set(leaf, (exclusiveMs.get(leaf) ?? 0) + ms);
  const visited = new Set<string>();
  for (
    let lookup: number | undefined = id;
    lookup !== undefined;
    lookup = parentById.get(lookup)
  ) {
    const label = frameLabel(nodes.get(lookup));
    if (visited.has(label)) continue;
    visited.add(label);
    inclusiveMs.set(label, (inclusiveMs.get(label) ?? 0) + ms);
  }
});

const report = (title: string, map: ReadonlyMap<string, number>) => {
  console.log(`--- ${title} ---`);
  for (const [label, ms] of [...map]
    .sort((a, b) => b[1] - a[1])
    .slice(0, rows)) {
    console.log(`${ms.toFixed(0).padStart(8)} ms  ${label}`);
  }
};
const spanMs = (profile.endTime - profile.startTime) / 1000;
console.log(
  `profile span ${spanMs.toFixed(0)} ms, ${profile.samples.length} samples`,
);
report("self", exclusiveMs);
report("inclusive", inclusiveMs);

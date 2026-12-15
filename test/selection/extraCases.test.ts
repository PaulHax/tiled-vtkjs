/**
 * Two more kinds through the one engine, selection only (every node drawable):
 * an additive point octree under a global point budget, compared with the
 * current breadth-first `selectNodes`; and a replacement quadtree under a
 * node cap, checked for history independence. Set SELECTION_SPIKE_OUT to save measurements.
 */

import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { IDENTITY } from "../../src/core/mat4";
import { lookAt, type SceneCamera } from "../../src/core/sceneCamera";
import { prepareSelectionCamera } from "../../src/core/selectionCamera";
import {
  createSelectionEngine,
  type StreamNode,
} from "../../src/core/stream/selectionEngine";
import {
  createTileVolume,
  volumeDistance,
  volumeInFrustum,
} from "../../src/core/stream/tileVolume";
import { selectNodes } from "./baselinePointBudget";
import { keyToString, type VoxelKey } from "../../src/points/octree";
import { createRandom, hashString } from "./prng";

const out = process.env.SELECTION_SPIKE_OUT;

const view = (
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): SceneCamera =>
  lookAt(eye, target, [0, 0, 1], {
    viewportCssPx: [1280, 720],
    verticalFov: Math.PI / 3,
    near: 0.5,
  });

type OctreeNode = StreamNode & { readonly voxel: VoxelKey };

/** Points on a hilly surface; a node exists where its cube meets it. */
const pointOctree = (maxLevel = 6, size = 1024): Map<string, OctreeNode> => {
  const surface = (x: number, y: number) =>
    60 +
    50 * Math.sin(x / 170) * Math.cos(y / 230) +
    20 * Math.sin(x / 41 + y / 57);
  const nodes = new Map<string, OctreeNode>();
  const build = (
    level: number,
    x: number,
    y: number,
    z: number,
  ): OctreeNode | null => {
    const s = size / 2 ** level;
    const x0 = -size / 2 + x * s,
      y0 = -size / 2 + y * s,
      z0 = z * s;
    let lo = Infinity,
      hi = -Infinity;
    for (let i = 0; i <= 4; i += 1)
      for (let j = 0; j <= 4; j += 1) {
        const h = surface(x0 + (i * s) / 4, y0 + (j * s) / 4);
        lo = Math.min(lo, h);
        hi = Math.max(hi, h);
      }
    if (hi < z0 || lo > z0 + s) return null;
    const children: OctreeNode[] = [];
    if (level < maxLevel)
      for (let c = 0; c < 8; c += 1) {
        const child = build(
          level + 1,
          2 * x + (c & 1),
          2 * y + ((c >> 1) & 1),
          2 * z + ((c >> 2) & 1),
        );
        if (child) children.push(child);
      }
    const voxel = { level, x, y, z };
    const key = keyToString(voxel);
    const random = createRandom(hashString(key, 5));
    const count = Math.round(16384 * (0.4 + 0.8 * random.next()));
    const node: OctreeNode = {
      key,
      voxel,
      volume: createTileVolume(
        {
          center: [x0 + s / 2, y0 + s / 2, z0 + s / 2],
          halfAxes: [s / 2, 0, 0, 0, s / 2, 0, 0, 0, s / 2],
        },
        IDENTITY,
      ),
      geometricError: s / 128,
      refine: "add",
      hasContent: true,
      count,
      bytes: count * 16,
      children,
    };
    nodes.set(key, node);
    return node;
  };
  build(0, 0, 0, 0);
  return nodes;
};

/** Selection by the current points walk with the point member's priorities. */
const currentPointSelection = (
  nodes: Map<string, OctreeNode>,
  camera: SceneCamera,
  pointBudget: number,
  cutoffPx: number,
  previous: ReadonlySet<string>,
): Set<string> => {
  const prepared = prepareSelectionCamera(camera);
  const hysteresis = Math.atan(8 / camera.projection.fy);
  const sse = (n: OctreeNode) =>
    prepared.screenSpaceError(
      n.geometricError,
      volumeDistance(n.volume, camera.eye),
    );
  return new Set(
    selectNodes({
      root: { level: 0, x: 0, y: 0, z: 0 },
      pointBudget,
      priority: (key) => {
        const k = keyToString(key);
        return (
          -prepared.centerRayOffset(nodes.get(k)!.volume.center) +
          (previous.has(k) ? hysteresis : 0)
        );
      },
      secondaryPriority: (key) => sse(nodes.get(keyToString(key))!),
      getNode: (key) => {
        const n = nodes.get(keyToString(key));
        if (!n || !volumeInFrustum(n.volume, prepared.planes)) return undefined;
        const children = (n.children as OctreeNode[]).map((c) => c.voxel);
        return {
          pointCount: n.count,
          children: children.length && sse(n) < cutoffPx ? [] : children,
        };
      },
    }).selected,
  );
};

const pointMetrics = (
  nodes: Map<string, OctreeNode>,
  camera: SceneCamera,
  selected: ReadonlySet<string>,
  budget: number,
) => {
  const prepared = prepareSelectionCamera(camera);
  let points = 0;
  const frontier: { sse: number; distance: number; count: number }[] = [];
  for (const key of selected) {
    const n = nodes.get(key)!;
    points += n.count;
    const refined = (n.children as OctreeNode[]).some((c) =>
      selected.has(c.key),
    );
    if (refined) continue;
    const distance = volumeDistance(n.volume, camera.eye);
    frontier.push({
      sse: prepared.screenSpaceError(n.geometricError, distance),
      distance,
      count: n.count,
    });
  }
  frontier.sort((a, b) => a.distance - b.distance);
  const half = Math.floor(frontier.length / 2);
  const mean = (list: typeof frontier) =>
    list.reduce((s, f) => s + f.sse * f.count, 0) /
    Math.max(
      1,
      list.reduce((s, f) => s + f.count, 0),
    );
  return {
    budgetUse: points / budget,
    nodes: selected.size,
    frontierSsePx: mean(frontier),
    nearSsePx: mean(frontier.slice(0, half)),
    farSsePx: mean(frontier.slice(half)),
    maxFrontierSsePx: Math.max(...frontier.map((f) => f.sse)),
  };
};

describe("one engine, other kinds", () => {
  it("additive octree under a global point budget", () => {
    const nodes = pointOctree();
    const root = nodes.get(keyToString({ level: 0, x: 0, y: 0, z: 0 }))!;
    const budget = 400_000;
    const cutoff = 1.5;
    const base: [number, number, number] = [0, -900, 420];
    const target: [number, number, number] = [0, 0, 60];
    const orbit = (deg: number) => {
      const a = (deg * Math.PI) / 180;
      return view(
        [
          base[0] * Math.cos(a) - base[1] * Math.sin(a),
          base[0] * Math.sin(a) + base[1] * Math.cos(a),
          base[2],
        ],
        target,
      );
    };
    // Small oscillating orbit (+/- 1 degree) after a settle.
    const frames = Array.from({ length: 240 }, (_, f) =>
      orbit(f < 60 ? 0 : Math.sin(((f - 60) / 60) * Math.PI)),
    );
    const runs: Record<string, unknown> = {};
    const record = (
      name: string,
      select: (
        camera: SceneCamera,
        previous: ReadonlySet<string>,
      ) => Set<string>,
    ) => {
      let previous = new Set<string>();
      let churnNodes = 0;
      let churnPoints = 0;
      let first: ReturnType<typeof pointMetrics> | null = null;
      for (let f = 0; f < frames.length; f += 1) {
        const next = select(frames[f]!, previous);
        if (f === 59) first = pointMetrics(nodes, frames[f]!, next, budget);
        if (f >= 60) {
          for (const k of next)
            if (!previous.has(k)) {
              churnNodes += 1;
              churnPoints += nodes.get(k)!.count;
            }
          for (const k of previous)
            if (!next.has(k)) {
              churnNodes += 1;
              churnPoints += nodes.get(k)!.count;
            }
        }
        previous = next;
      }
      runs[name] = {
        settled: first,
        churnNodesPerFrame: churnNodes / 180,
        churnPointsPerFrame: churnPoints / 180,
      };
    };
    record("current-breadth-first", (camera, previous) =>
      currentPointSelection(nodes, camera, budget, cutoff, previous),
    );
    for (const hysteresis of [0, 0.25]) {
      const engine = createSelectionEngine({
        trees: [{ root }],
        errorTargetPx: cutoff,
        budget: { maxCount: budget, hysteresis },
        contentState: () => "ready",
      });
      let frame = 0;
      record(`engine-best-first-h${hysteresis}`, (camera) => {
        engine.update(camera, frame++);
        const set = new Set<string>();
        for (let i = 0; i < engine.displayed.size; i += 1)
          set.add(engine.displayed.get(i).key);
        let count = 0;
        for (const key of set) {
          const { voxel, count: own } = nodes.get(key)!;
          count += own;
          if (voxel.level === 0) continue;
          const parent = keyToString({
            level: voxel.level - 1,
            x: Math.floor(voxel.x / 2),
            y: Math.floor(voxel.y / 2),
            z: Math.floor(voxel.z / 2),
          });
          if (!set.has(parent))
            throw new Error(`Frame ${frame} lacks parent ${parent} of ${key}`);
        }
        expect(count).toBeLessThanOrEqual(budget);
        return set;
      });
    }
    if (out) {
      console.log(JSON.stringify(runs, null, 1));
      writeFileSync(
        out + "/additive-octree.json",
        JSON.stringify(
          { nodes: nodes.size, budget, cutoffPx: cutoff, runs },
          null,
          1,
        ),
      );
    }
    expect(Object.keys(runs)).toHaveLength(3);
  });

  it("replacement quadtree under a node cap reaches one cut from any history", () => {
    const size = 20_000;
    const build = (
      key: string,
      level: number,
      x: number,
      y: number,
      s: number,
    ): StreamNode => ({
      key,
      volume: createTileVolume(
        { center: [x, y, 50], halfAxes: [s / 2, 0, 0, 0, s / 2, 0, 0, 0, 50] },
        IDENTITY,
      ),
      geometricError: s / 32,
      refine: "replace",
      hasContent: true,
      count: 0,
      bytes: 100_000,
      children: level < 9 ? null : [],
    });
    const root = build("root", 0, 0, 0, size);
    const children = new WeakMap<StreamNode, readonly StreamNode[]>();
    const expand = (node: StreamNode) => {
      const known = children.get(node);
      if (known) return known;
      const [x, y] = node.volume.center;
      const level = node.key.split("/").length;
      const offset = size / 2 ** (level + 1);
      const result = [0, 1, 2, 3].map((q) =>
        build(
          node.key + "/" + q,
          level,
          x + (q & 1 ? offset : -offset),
          y + (q & 2 ? offset : -offset),
          2 * offset,
        ),
      );
      children.set(node, result);
      return result;
    };
    const final = view([300, -2500, 900], [300, 0, 0]);
    const histories: SceneCamera[][] = [
      [],
      [view([0, -9000, 6000], [0, 0, 0])],
      [
        view([3000, 2000, 400], [3000, 3000, 0]),
        view([-4000, 0, 2000], [0, 0, 0]),
      ],
      [view([300, -800, 200], [300, 0, 0])],
      [
        view([300, -2600, 950], [300, 0, 0]),
        view([310, -2480, 880], [300, 0, 0]),
      ],
    ];
    const results: Record<string, unknown> = {};
    for (const [name, policy] of [
      ["no-hysteresis", { hysteresis: 0, merge: 1 }],
      ["budget-hysteresis-0.25", { hysteresis: 0.25, merge: 1 }],
      ["merge-0.6", { hysteresis: 0, merge: 0.6 }],
    ] as const) {
      if (!out && name !== "no-hysteresis") continue;
      const cuts = new Set<string>();
      let capUse = 0;
      for (const history of histories) {
        const ready = new Set<string>();
        const random = createRandom(hashString(name + history.length, 3));
        const engine = createSelectionEngine({
          trees: [{ root, expand }],
          errorTargetPx: 2,
          mergeRatio: policy.merge,
          budget: { maxNodes: 150, hysteresis: policy.hysteresis },
          contentState: (node) => (ready.has(node.key) ? "ready" : "loading"),
        });
        let frame = 0;
        const settle = (camera: SceneCamera, frames: number) => {
          for (let i = 0; i < frames; i += 1) {
            engine.invalidate();
            engine.update(camera, frame++);
            if (engine.wanted.size === 0) break;
            for (let w = 0; w < engine.wanted.size; w += 1)
              if (random.next() < 0.4) ready.add(engine.wanted.get(w).key);
          }
        };
        for (const camera of history) settle(camera, 40);
        settle(final, 120);
        const keys: string[] = [];
        for (let i = 0; i < engine.displayed.size; i += 1)
          keys.push(engine.displayed.get(i).key);
        cuts.add(keys.sort().join(","));
        capUse = engine.stats.budgetNodes;
      }
      results[name] = {
        histories: histories.length,
        distinctSettledCuts: cuts.size,
        nodesInCut: capUse,
      };
    }
    if (out) {
      console.log(JSON.stringify(results, null, 1));
      writeFileSync(
        out + "/capped-quadtree.json",
        JSON.stringify(results, null, 1),
      );
    }
    expect(
      (results["no-hysteresis"] as { distinctSettledCuts: number })
        .distinctSettledCuts,
    ).toBe(1);
  });
});

import { describe, expect, it } from "vitest";

import { IDENTITY } from "../mat4";
import { lookAt, type SceneCamera } from "../sceneCamera";
import {
  createSelectionEngine,
  type BudgetGroup,
  type ContentState,
  type SelectionEngine,
  type StreamNode,
} from "./selectionEngine";
import { createTileCache } from "./tileCache";
import { createTileVolume } from "./tileVolume";

type Vec3 = readonly [number, number, number];

/** A quadtree of `levels` levels over a square of side `size` at z = 0. */
const quadtree = (
  levels: number,
  size = 1024,
  refine: "replace" | "add" = "replace",
): StreamNode => {
  const build = (
    key: string,
    level: number,
    x: number,
    y: number,
    s: number,
  ): StreamNode => ({
    key,
    volume: createTileVolume(
      { center: [x, y, 5], halfAxes: [s / 2, 0, 0, 0, s / 2, 0, 0, 0, 5] },
      IDENTITY,
    ),
    geometricError: s / 16,
    refine,
    hasContent: true,
    count: 1000,
    bytes: 1000,
    children:
      level + 1 < levels
        ? [0, 1, 2, 3].map((q) =>
            build(
              `${key}/${q}`,
              level + 1,
              x + (q & 1 ? s / 4 : -s / 4),
              y + (q & 2 ? s / 4 : -s / 4),
              s / 2,
            ),
          )
        : [],
  });
  return build("root", 0, 0, 0, size);
};

const camera = (eye: Vec3, target: Vec3): SceneCamera =>
  lookAt(eye, target, [0, 0, 1], {
    viewportCssPx: [800, 600],
    verticalFov: Math.PI / 3,
    near: 0.5,
  });

const keys = (list: SelectionEngine["displayed"]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < list.size; i += 1) out.push(list.get(i).key);
  return out.sort();
};

const engineWith = (
  root: StreamNode,
  state: (key: string) => ContentState,
  options: Partial<Parameters<typeof createSelectionEngine>[0]> = {},
) =>
  createSelectionEngine({
    trees: [{ root }],
    errorTargetPx: 16,
    contentState: (node) => state(node.key),
    ...options,
  });

const mulberry = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe("createSelectionEngine", () => {
  const root = quadtree(5);
  const views = [
    camera([0, -900, 700], [0, 0, 0]),
    camera([200, -300, 180], [200, 0, 0]),
    camera([-300, -200, 90], [-300, 50, 0]),
    camera([0, 0, 3000], [0, 1, 0]),
  ];

  it("wants the same tiles for the same camera and resident set regardless of history", () => {
    const resident = new Set<string>();
    const everything = (node: StreamNode) => {
      resident.add(node.key);
      node.children?.forEach(everything);
    };
    everything(root);
    const state = (key: string): ContentState =>
      resident.has(key) ? "ready" : "unloaded";
    const settledAt = (history: readonly SceneCamera[]) => {
      const engine = engineWith(root, state);
      history.forEach((view, frame) => engine.update(view, frame));
      // Settle: two passes at the final camera with a static resident set.
      engine.invalidate();
      engine.update(views[1]!, history.length);
      const used: string[] = [];
      for (let i = 0; i < engine.used.size; i += 1)
        used.push(engine.used.get(i).key);
      return { used: used.sort(), displayed: keys(engine.displayed) };
    };
    const reference = settledAt([views[1]!]);
    for (const history of [
      [views[0]!, views[1]!],
      [views[3]!, views[2]!, views[1]!],
      [views[2]!, views[0]!, views[3]!, views[1]!],
    ])
      expect(settledAt(history)).toEqual(reference);
  });

  it("never withdraws displayed detail while its replacement is incomplete, for any arrival order", () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const random = mulberry(seed);
      const ready = new Set<string>();
      const engine = engineWith(root, (key) =>
        ready.has(key) ? "ready" : "loading",
      );
      let previous = new Set<string>();
      for (let frame = 0; frame < 160; frame += 1) {
        const view = views[Math.floor(frame / 40) % views.length]!;
        engine.update(view, frame);
        const displayed = new Set(keys(engine.displayed));
        // A tile leaves only when it is replaced: by a displayed ancestor that
        // was displayed before (merge), or by displayed descendants.
        for (const key of previous) {
          if (displayed.has(key)) continue;
          const replacedByDescendant = [...displayed].some((d) =>
            d.startsWith(`${key}/`),
          );
          const replacedByAncestor = [...displayed].some((d) =>
            key.startsWith(`${d}/`),
          );
          expect(
            replacedByDescendant || replacedByAncestor,
            `seed ${seed} frame ${frame}: ${key} left without replacement`,
          ).toBe(true);
        }
        previous = displayed;
        // Deliver a random subset of the wanted tiles.
        for (let i = 0; i < engine.wanted.size; i += 1)
          if (random() < 0.3) ready.add(engine.wanted.get(i).key);
        engine.invalidate();
      }
    }
  });

  it("publishes the healthy replacement siblings after a permanent failure", () => {
    const root = quadtree(2);
    const engine = engineWith(
      root,
      (key) => (key === "root/0" ? "failed" : "ready"),
      { progressive: true },
    );
    engine.update(views[1]!, 0);
    expect(keys(engine.displayed)).toEqual(["root/1", "root/2", "root/3"]);
    expect(keys(engine.wanted)).toEqual([]);
  });

  it("draws an ancestor while a lazily expanded subtree is unresolved", () => {
    const full = quadtree(2);
    const root = { ...full, children: null };
    let children: typeof full.children = null;
    let expansions = 0;
    const engine = engineWith(root, () => "ready", {
      trees: [
        {
          root,
          expand(node) {
            expansions += 1;
            return node === root ? children : node.children;
          },
        },
      ],
    });
    engine.update(views[1]!, 0);
    expect(keys(engine.displayed)).toEqual(["root"]);
    expect(keys(engine.pendingChildren)).toEqual(["root"]);
    expect(expansions).toBe(1);
    children = full.children;
    engine.invalidate();
    engine.update(views[1]!, 1);
    expect(keys(engine.displayed)).toEqual([
      "root/0",
      "root/1",
      "root/2",
      "root/3",
    ]);
    expect(keys(engine.pendingChildren)).toEqual([]);
    expect(expansions).toBe(2);
  });

  it("keeps loaded children when an unloaded sibling becomes visible", () => {
    const tree = quadtree(2);
    const ready = new Set(["root", "root/0", "root/1", "root/2", "root/3"]);
    const engine = engineWith(tree, (key) =>
      ready.has(key) ? "ready" : "unloaded",
    );
    // Close over the lower-left child: the root refines.
    const left = camera([-256, -700, 300], [-256, -256, 0]);
    engine.update(left, 0);
    expect(keys(engine.displayed)).toEqual([
      "root/0",
      "root/1",
      "root/2",
      "root/3",
    ]);
    // The upper-right child is evicted while out of view, then panned into view.
    ready.delete("root/3");
    engine.invalidate();
    engine.update(camera([256, -300, 300], [256, 256, 0]), 1);
    expect(keys(engine.displayed)).toEqual(["root/0", "root/1", "root/2"]);
    expect(keys(engine.wanted)).toEqual(["root/3"]);
  });

  it("does not reload when zooming out and back within the cache cap", () => {
    const tree = quadtree(6);
    const cache = createTileCache({ maxBytes: 1e9 });
    let fetches = 0;
    const engine = engineWith(tree, (key) =>
      cache.has(key) ? "ready" : "unloaded",
    );
    const near = camera([0, -200, 150], [0, 0, 0]);
    const far = camera([0, -4000, 3000], [0, 0, 0]);
    const run = (view: SceneCamera, from: number) => {
      for (let frame = from; frame < from + 20; frame += 1) {
        engine.update(view, frame);
        for (let i = 0; i < engine.wanted.size; i += 1) {
          const s = engine.wanted.get(i);
          if (!cache.has(s.key)) {
            cache.add(s.key, s.node.bytes, s.depth, frame);
            fetches += 1;
          }
        }
        for (let i = 0; i < engine.used.size; i += 1)
          cache.markUsed(engine.used.get(i).key, frame);
        cache.trim(frame);
        engine.invalidate();
      }
    };
    run(near, 0);
    run(far, 20);
    const before = fetches;
    run(near, 40);
    expect(fetches).toBe(before);
  });

  it("allocates no per-node objects once warm", () => {
    const engine = engineWith(quadtree(9, 4096), () => "ready");
    const views = {
      small: camera([0, -2000, 3000], [0, 0, 0]),
      large: camera([0, -300, 40], [0, 200, 0]),
    };
    let frame = 0;
    const measure = (view: SceneCamera, gc: () => void) => {
      gc();
      const before = process.memoryUsage().heapUsed;
      const passes = 100;
      for (let i = 0; i < passes; i += 1) {
        engine.invalidate();
        engine.update(view, frame++);
      }
      return {
        bytes: (process.memoryUsage().heapUsed - before) / passes,
        visited: engine.stats.lastNodesVisited,
      };
    };
    for (let i = 0; i < 2000; i += 1) {
      engine.invalidate();
      engine.update(i % 2 ? views.small : views.large, frame++);
    }
    const gc = (globalThis as { gc?: () => void }).gc;
    if (!gc) return;
    const small = measure(views.small, gc);
    const large = measure(views.large, gc);
    expect(large.visited).toBeGreaterThan(small.visited * 10);
    // Bytes per extra node visited. Node state and lists are reused; what
    // remains is V8 boxing the doubles computed per node (about 90 bytes).
    // One retained object per node would add at least 64 more.
    const slope = (large.bytes - small.bytes) / (large.visited - small.visited);
    expect(slope).toBeLessThan(128);
  });

  it("spends a shared count budget best-first across two trees", () => {
    const a = quadtree(5, 1024, "add");
    const b: StreamNode = (() => {
      const shift = (node: StreamNode): StreamNode => ({
        ...node,
        key: `b:${node.key}`,
        volume: createTileVolume(
          {
            center: [node.volume.center[0] + 1500, node.volume.center[1], 5],
            halfAxes: [
              node.volume.data[3]!,
              0,
              0,
              0,
              node.volume.data[7]!,
              0,
              0,
              0,
              5,
            ],
          },
          IDENTITY,
        ),
        children: node.children?.map(shift) ?? null,
      });
      return shift(quadtree(5, 1024, "add"));
    })();
    const engine = createSelectionEngine({
      trees: [{ root: a }, { root: b }],
      errorTargetPx: 1,
      budget: { maxCount: 40_000 },
      contentState: () => "ready",
    });
    engine.update(camera([750, -1500, 900], [750, 0, 0]), 0);
    let total = 0;
    const perTree = { a: 0, b: 0 };
    for (let i = 0; i < engine.displayed.size; i += 1) {
      const s = engine.displayed.get(i);
      total += s.node.count;
      perTree[s.key.startsWith("b:") ? "b" : "a"] += s.node.count;
    }
    expect(total).toBeLessThanOrEqual(40_000);
    expect(total).toBeGreaterThan(30_000);
    expect(perTree.a).toBeGreaterThan(0);
    expect(perTree.b).toBeGreaterThan(0);
  });
  it("counts only visible render nodes against a node cap and keeps sibling coverage", () => {
    const full = quadtree(2);
    const near = { ...full.children![0]!, volume: full.volume };
    const far = {
      ...full.children![1]!,
      volume: createTileVolume(
        {
          center: [20_000, 0, 0],
          halfAxes: [100, 0, 0, 0, 100, 0, 0, 0, 20],
        },
        IDENTITY,
      ),
    };
    const root = { ...full, children: [near, far] };
    const engine = engineWith(root, () => "ready", {
      trees: [{ root, budgetGroup: { maxNodes: 1 } }],
    });
    engine.update(views[1]!, 0);
    const visible = Array.from({ length: engine.displayed.size }, (_, index) =>
      engine.displayed.get(index),
    ).filter((node) => node.inFrustum);
    expect(visible.map((node) => node.key)).toEqual([near.key]);
    expect(keys(engine.displayed)).toContain(far.key);
  });

  it("spends a count across trees in one group and leaves a separate group independent", () => {
    const shared: BudgetGroup = { maxCount: 4000 };
    const independent: BudgetGroup = { maxCount: 4000 };
    const withPrefix = (node: StreamNode, prefix: string): StreamNode => ({
      ...node,
      key: prefix + node.key,
      children:
        node.children?.map((child) => withPrefix(child, prefix)) ?? null,
    });
    const trees = [
      { root: withPrefix(quadtree(2), "near:"), budgetGroup: shared },
      { root: withPrefix(quadtree(2), "far:"), budgetGroup: shared },
      { root: withPrefix(quadtree(2), "separate:"), budgetGroup: independent },
    ];
    const engine = createSelectionEngine({
      trees,
      errorTargetPx: 1,
      contentState: () => "ready",
    });
    engine.update(views[1]!, 0);
    const cut = keys(engine.displayed);
    expect(cut.filter((key) => !key.startsWith("separate:"))).toEqual([
      "far:root",
      "near:root",
    ]);
    expect(cut.filter((key) => key.startsWith("separate:"))).toHaveLength(4);
  });
});

it("recomputes descendant depths after rerooting", () => {
  const root = quadtree(3);
  const child = root.children![0]!;
  const engine = engineWith(root, () => "ready");
  const view = camera([0, -900, 700], [0, 0, 0]);
  engine.update(view, 0);
  expect(engine.selected(child.key)?.depth).toBe(1);
  engine.setTrees([{ root: child }]);
  engine.update(view, 1);
  expect(engine.selected(child.key)?.depth).toBe(0);
  expect(engine.selected(child.children![0]!.key)?.depth).toBe(1);
});

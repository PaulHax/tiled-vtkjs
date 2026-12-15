import type { SceneCamera } from "../../src/core/sceneCamera";
/** The selection engine with a byte-capped LRU, as a simulator algorithm. */

import {
  compareWanted,
  createSelectionEngine,
  type BudgetGroup,
  type SelectionBudget,
  type SelectionEngine,
  type SelectedNode,
} from "../../src/core/stream/selectionEngine";
import {
  compareReplacementRequests,
  mayRequestUnderCacheLimit,
} from "../../src/core/stream/requestPriority";
import { createTileCache } from "../../src/core/stream/tileCache";
import { createTilesetTreeBuilder } from "../../src/tiles3d/selection/tilesetTree";
import type { AlgorithmSetup, SimAlgorithm } from "./algorithm";
import { depthOf } from "./tilesets";

export type EngineAlgorithmOptions = {
  readonly name?: string;
  readonly budget?: SelectionBudget;
  readonly mergeRatio?: number;
  readonly bestFirst?: boolean;
  readonly budgetGroup?: BudgetGroup;
  readonly progressive?: boolean;
  readonly rank?: (a: SelectedNode, b: SelectedNode) => number;
  /** Frames to publish a changed displayed set; the screen shows the last. */
  readonly publishFrames?: number;
  readonly onContentState?: (keyName: string) => void;
};

export type EngineAlgorithm = SimAlgorithm & {
  readonly engine: SelectionEngine;
};

const makeTree = (tileset: AlgorithmSetup["tileset"]) =>
  createTilesetTreeBuilder()({
    root: tileset.root,
    modelMatrix: tileset.modelMatrix,
    bytes: (tile) => tileset.bytes.get(tile.id) ?? 0,
    count: (tile) => tileset.splats.get(tile.id) ?? 0,
  });

export const createDrawableCut = (
  setup: AlgorithmSetup,
  budgetGroup: BudgetGroup,
) => {
  const engine = createSelectionEngine({
    trees: [{ root: makeTree(setup.tileset).root, budgetGroup }],
    errorTargetPx: setup.errorTargetPx,
    progressive: true,
    contentState: () => "ready",
  });
  return (camera: SceneCamera, frame: number): string[] => {
    engine.update(camera, frame);
    const visible: string[] = [];
    for (let i = 0; i < engine.displayed.size; i += 1) {
      const node = engine.displayed.get(i);
      if (node.inFrustum) visible.push(node.key);
    }
    return visible;
  };
};

export const createEngineAlgorithm = (
  setup: AlgorithmSetup,
  options: EngineAlgorithmOptions = {},
): EngineAlgorithm => {
  const { tileset, errorTargetPx, uploadFrames } = setup;
  const tree = makeTree(tileset);
  let frame = 0;
  const readyAt = new Map<string, number>();
  const uploading = new Map<string, number>();
  const cache = createTileCache({
    maxBytes: setup.cacheBytes,
    onEvict: (key) => {
      readyAt.delete(key);
      uploading.delete(key);
    },
  });
  const engine = createSelectionEngine({
    trees: [{ root: tree.root, budgetGroup: options.budgetGroup }],
    errorTargetPx,
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.mergeRatio ? { mergeRatio: options.mergeRatio } : {}),
    ...(options.bestFirst ? { bestFirst: true } : {}),
    progressive: options.progressive,
    contentState: (node) => {
      options.onContentState?.(node.key);
      const at = readyAt.get(node.key);
      return at === undefined ? "unloaded" : at <= frame ? "ready" : "loading";
    },
  });
  let drawn = new Set<string>();
  let screen = new Set<string>();
  let publishing: { readonly ids: Set<string>; readonly done: number } | null =
    null;

  return {
    name: options.name ?? "engine",
    engine,
    delivered(id, at) {
      frame = at;
      if (readyAt.has(id)) return;
      cache.add(id, tileset.bytes.get(id) ?? 0, depthOf(id), at);
      readyAt.set(id, at + uploadFrames);
      uploading.set(id, at + uploadFrames);
    },
    step(camera, at) {
      frame = at;
      for (const [id, ready] of uploading)
        if (ready <= at) {
          uploading.delete(id);
          engine.invalidate();
        }
      engine.update(camera, at);
      for (let i = 0; i < engine.used.size; i += 1)
        cache.markUsed(engine.used.get(i).key, at);
      cache.trim(at);
      const next = new Set<string>();
      for (let i = 0; i < engine.displayed.size; i += 1)
        if (engine.displayed.get(i).inFrustum)
          next.add(engine.displayed.get(i).key);
      drawn = next;
      const lag = options.publishFrames;
      if (lag === undefined) {
        screen = drawn;
        return;
      }
      if (publishing && publishing.done <= at) {
        screen = publishing.ids;
        publishing = null;
      }
      const same =
        drawn.size === screen.size && [...drawn].every((id) => screen.has(id));
      if (!publishing && !same) publishing = { ids: drawn, done: at + lag };
    },
    drawn: () => screen,
    requests() {
      const list = [];
      const saturated = cache.isFull();
      for (let i = 0; i < engine.wanted.size; i += 1) {
        const selected = engine.wanted.get(i);
        if (
          !cache.has(selected.key) &&
          mayRequestUnderCacheLimit(selected, saturated)
        )
          list.push(selected);
      }
      const rank =
        options.rank ??
        (options.progressive ? compareReplacementRequests : compareWanted);
      return list.sort(rank).map(({ key }) => key);
    },
    counters: () => ({
      passes: engine.stats.passes,
      visits: engine.stats.nodesVisited,
      residentBytes: cache.bytes,
      gpuBytes: cache.bytes,
      decodedBytes: 0,
    }),
  };
};

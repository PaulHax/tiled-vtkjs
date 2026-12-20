/**
 * One frame-coherent selection engine for streamed hierarchies of any kind:
 * 3D Tiles meshes and splats, point octrees, terrain quadtrees.
 *
 * Trees are supplied as neutral `StreamNode`s by a tree adapter. One `update`
 * per frame marks the nodes the camera uses, derives the displayed set from
 * which used nodes are drawable, and lists the nodes that still need content.
 * Wanted detail depends only on the camera, fixed policy and the hierarchy
 * in live providers. The simulator can compare refinement policies.
 * Displayed detail never drops below what was displayed while its replacement
 * is incomplete:
 *
 * - used: nodes in the frustum whose parent refines, every sibling of a used
 *   `replace` node (so a pan never reveals an unrequested sibling), and every
 *   ancestor on the path;
 * - a `replace` node displays its used children only when each of them is
 *   drawable or is itself fully displayed by its own children; otherwise the
 *   node stands in if it is drawable and was displayed in the previous pass,
 *   and only then are its displayed descendants withdrawn;
 * - a used leaf whose content is not drawable yet keeps whichever of its
 *   descendants were displayed in the previous pass;
 * - an `add` node displays its own drawable content alongside its children.
 *
 * Refinement is decided depth-first against the error target, or best-first
 * from a priority queue when a budget caps the summed primitive count or the
 * number of displayed nodes. Trees in the same budget group spend it together. Contentless nodes always refine and never
 * stand in. A pass allocates nothing per node once every visited node has been
 * seen: lists are reused and per-node state is stamped with the pass number.
 */

import {
  copySelectionCamera,
  prepareSelectionCamera,
  sameSelectionCamera,
  type PreparedSelectionCamera,
} from "../selectionCamera";
import type { SceneCamera } from "../sceneCamera";
import { volumeDistance, volumeInFrustum, type TileVolume } from "./tileVolume";

type Refine = "replace" | "add";

/** A node as a tree adapter presents it. Immutable; replace it to change it. */
export type StreamNode = {
  /** Unique across every tree of one engine. */
  readonly key: string;
  readonly volume: TileVolume;
  /** World-space geometric error; point spacing for point octrees. */
  readonly geometricError: number;
  readonly refine: Refine;
  readonly hasContent: boolean;
  /** Primitives drawn by the node's own content: points, splats. */
  readonly count: number;
  readonly triangles?: number;
  /** False until the provider knows the primitive counts for this content. */
  readonly costKnown?: boolean;
  readonly bytes: number;
  /** `null` while the children are not known, for example an unread page. */
  readonly children: readonly StreamNode[] | null;
};

export type StreamTree = {
  readonly root: StreamNode;
  /** Overrides the engine's error target for this tree. */
  readonly errorTargetPx?: number;
  /** Resolve a node with unknown children when the camera needs finer detail. */
  readonly expand?: (node: StreamNode) => readonly StreamNode[] | null;
  /** Excludes a branch even from the offscreen sibling requests. */
  readonly eligible?: (
    node: StreamNode,
    view: PreparedSelectionCamera,
  ) => boolean;
  /** Restricts prefetch of offscreen children in a replacement group. */
  readonly prefetchSibling?: (
    child: StreamNode,
    siblingCount: number,
    parent: StreamNode,
  ) => boolean;
  /** Additional provider culling, such as the globe horizon. */
  readonly visible?: (
    node: StreamNode,
    view: PreparedSelectionCamera,
  ) => boolean;
  /** Trees share a budget by holding the same group. */
  readonly budgetGroup?: BudgetGroup;
};

/** `ready` is drawable content; `failed` is final and never stands in. */
export type ContentState = "unloaded" | "loading" | "ready" | "failed";

type MeasureError = (
  node: StreamNode,
  distance: number,
  view: PreparedSelectionCamera,
) => number;

export type BudgetGroup = {
  /** Upper bound on the summed `count` of displayed content. */
  readonly maxCount?: number;
  readonly maxTriangles?: number;
  /** Upper bound on the number of displayed content nodes. */
  readonly maxNodes?: number;
  /**
   * Advantage, as a fraction, of nodes refined in the previous pass in the
   * best-first order. Default zero.
   */
  readonly hysteresis?: number;
};

export type SelectionBudget = BudgetGroup;

type SelectionConfig = Readonly<{
  trees: readonly StreamTree[];
  errorTargetPx: number;
  /** Default: projected `geometricError` at the node's distance. */
  errorMetric?: MeasureError;
  /** Mark every sibling of a used `replace` node as used. Default true. */
  loadSiblings?: boolean;
  /**
   * A node refined in the previous pass stays refined until its error drops
   * below `errorTargetPx * mergeRatio`. Default 1: no hysteresis.
   */
  mergeRatio?: number;
  budget?: SelectionBudget;
  /** Decide refinement best-first even without a budget. */
  bestFirst?: boolean;
  /**
   * Also want every used ancestor level between the displayed cut and the
   * leaves, and let a drawable one stand in for its incomplete children even
   * if it was not displayed before, so detail arrives coarse to fine.
   */
  progressive?: boolean;
  contentState: (node: StreamNode) => ContentState;
  now?: () => number;
}>;

export type SelectedNode = {
  readonly node: StreamNode;
  readonly key: string;
  readonly depth: number;
  readonly parent: SelectedNode | null;
  /** Valid for nodes visited by the latest pass. */
  readonly inFrustum: boolean;
  readonly error: number;
  readonly distance: number;
  readonly centerOffset: number;
  /** Levels below the nearest displayed ancestor; depth + 1 when none. */
  readonly belowDisplayed: number;
  /** A leaf of the used set in the latest pass. */
  readonly leaf: boolean;
  /** The visible leaf needs child metadata before it can split. */
  readonly expanding: boolean;
  /** Pin in cache without requesting content. */
  readonly cached: boolean;
  /** A descendant still covers a pending ancestor. */
  readonly history: boolean;
};

type SelectedNodes = {
  readonly size: number;
  get(index: number): SelectedNode;
};

type SelectionMetrics = Readonly<{
  passes: number;
  skippedUpdates: number;
  nodesVisited: number;
  lastNodesVisited: number;
  lastPassMs: number;
  totalPassMs: number;
  /** Summed count and node total of the budgeted refinement. */
  budgetCount: number;
  budgetNodes: number;
}>;

export type SelectionEngine = {
  /**
   * Run a pass if the camera changed or `invalidate` was called since the
   * last one. Returns whether a pass ran.
   */
  update(camera: SceneCamera, frame: number): boolean;
  /** A node's content state or the tree changed. */
  invalidate(): void;
  setTrees(trees: readonly StreamTree[]): void;
  /** Drawable nodes to display, culled or not. */
  readonly displayed: SelectedNodes;
  /** Displayed or kicked nodes whose content is unloaded or loading. */
  readonly wanted: SelectedNodes;
  /** Nodes the cache must keep: used this pass, with their ancestors. */
  readonly used: SelectedNodes;
  /** Used nodes whose children are not known yet. */
  readonly pendingChildren: SelectedNodes;
  isDisplayed(key: string): boolean;
  isUsed(key: string): boolean;
  selected(key: string): SelectedNode | undefined;
  readonly stats: SelectionMetrics;
};

type State = {
  -readonly [K in keyof SelectedNode]: SelectedNode[K];
} & {
  parent: State | null;
  children: State[];
  childrenOf: readonly StreamNode[] | null;
  target: number;
  tree: StreamTree;
  expansionPass: number;
  eligible: boolean;
  visitPass: number;
  usedPass: number;
  retainPass: number;
  costProbePass: number;
  activePass: number;
  kickedPass: number;
  leafPass: number;
  readyChildrenPass: number;
  displayedPass: number;
  /** Pass in which this node or a descendant was displayed. */
  coverPass: number;
  refinePass: number;
  content: ContentState;
  contentPass: number;
  score: number;
  deltaCount: number;
  deltaTriangles: number;
  deltaNodes: number;
};

const createList = () => {
  const items: State[] = [];
  return {
    get size() {
      return items.length;
    },
    get: (index: number) => items[index]!,
    clear() {
      items.length = 0;
    },
    push(state: State) {
      items.push(state);
    },
  };
};

/** Coarse-to-fine request order: nearest the displayed cut first. */
export const compareWantedCoarseFirst = (
  a: SelectedNode,
  b: SelectedNode,
): number =>
  a.belowDisplayed - b.belowDisplayed ||
  Number(b.inFrustum) - Number(a.inFrustum) ||
  b.error - a.error ||
  a.centerOffset - b.centerOffset;

/** Request order: in frustum, larger error, nearer the view centre, shallower. */
export const compareWanted = (a: SelectedNode, b: SelectedNode): number =>
  Number(b.inFrustum) - Number(a.inFrustum) ||
  b.error - a.error ||
  a.centerOffset - b.centerOffset ||
  a.depth - b.depth;

const projectedError: MeasureError = (node, distance, view) =>
  view.screenSpaceError(node.geometricError, distance);

export const createSelectionEngine = (
  options: SelectionConfig,
): SelectionEngine => {
  const defaultTarget = options.errorTargetPx;
  if (!Number.isFinite(defaultTarget) || defaultTarget <= 0)
    throw new RangeError("errorTargetPx must be finite and > 0");
  const metric = options.errorMetric ?? projectedError;
  const loadSiblings = options.loadSiblings ?? true;
  const merge = options.mergeRatio ?? 1;
  const budget = options.budget;
  let bestFirst = !!budget || !!options.bestFirst;
  const totals = new Map<
    BudgetGroup,
    { count: number; triangles: number; nodes: number; unknownRoots: boolean }
  >();
  const progressive = !!options.progressive;
  const now = options.now ?? (() => performance.now());
  const { contentState: readContent } = options;

  let trees = options.trees;
  const states = new Map<string, State>();
  let pass = 0;
  let dirty = true;
  let lastCamera: SceneCamera | null = null;
  let view: PreparedSelectionCamera;
  let position: readonly [number, number, number] = [0, 0, 0];

  const displayed = createList();
  const wanted = createList();
  const used = createList();
  const pendingChildren = createList();
  const candidates: State[] = [];

  const stats = {
    passes: 0,
    skippedUpdates: 0,
    nodesVisited: 0,
    lastNodesVisited: 0,
    lastPassMs: 0,
    totalPassMs: 0,
    budgetCount: 0,
    budgetNodes: 0,
  };

  const stateFor = (
    node: StreamNode,
    parent: State | null,
    target: number,
    tree: StreamTree,
  ): State => {
    const depth = parent ? parent.depth + 1 : 0;
    let state = states.get(node.key);
    if (!state) {
      state = {
        node,
        key: node.key,
        depth,
        parent,
        inFrustum: false,
        error: 0,
        distance: 0,
        centerOffset: 0,
        belowDisplayed: 0,
        leaf: false,
        expanding: false,
        cached: false,
        history: false,
        children: [],
        childrenOf: null,
        target,
        tree,
        eligible: true,
        expansionPass: -1,
        visitPass: -1,
        usedPass: -1,
        retainPass: -1,
        costProbePass: -1,
        activePass: -1,
        kickedPass: -1,
        leafPass: -1,
        readyChildrenPass: -1,
        displayedPass: -1,
        coverPass: -1,
        refinePass: -1,
        content: "unloaded",
        contentPass: -1,
        score: 0,
        deltaCount: 0,
        deltaTriangles: 0,
        deltaNodes: 0,
      };
      states.set(node.key, state);
    } else {
      if (state.node !== node || state.tree !== tree || state.depth !== depth) {
        state.childrenOf = null;
        state.children.length = 0;
        state.expansionPass = -1;
        state.contentPass = -1;
      }
      state.depth = depth;
      state.node = node;
      state.parent = parent;
      state.target = target;
      state.tree = tree;
    }
    return state;
  };

  const childrenOf = (state: State): State[] => {
    if (state.expansionPass === pass) return state.children;
    state.expansionPass = pass;
    const nodes =
      state.node.children ?? state.tree.expand?.(state.node) ?? null;
    if (state.childrenOf !== nodes) {
      state.childrenOf = nodes;
      state.children.length = nodes?.length ?? 0;
      for (let i = 0; i < state.children.length; i += 1)
        state.children[i] = stateFor(
          nodes![i]!,
          state,
          state.target,
          state.tree,
        );
    } else if (nodes) {
      for (let i = 0; i < state.children.length; i += 1) {
        const child = state.children[i]!;
        child.target = state.target;
        child.tree = state.tree;
      }
    }
    return state.children;
  };

  const reset = (state: State): void => {
    if (state.visitPass === pass) return;
    state.visitPass = pass;
    stats.nodesVisited += 1;
    const volume = state.node.volume;
    state.eligible = state.tree.eligible?.(state.node, view) ?? true;
    state.inFrustum =
      state.eligible &&
      volumeInFrustum(volume, view.planes) &&
      (state.tree.visible?.(state.node, view) ?? true);
    state.distance = volumeDistance(volume, position);
    state.error = metric(state.node, state.distance, view);
    state.centerOffset = view.centerRayOffset(volume.center);
  };

  // Residency can change between passes. Read it once per node in each pass.
  const contentState = (state: State): ContentState => {
    if (state.contentPass !== pass) {
      state.content = readContent(state.node);
      state.contentPass = pass;
    }
    return state.content;
  };
  const isUsed = (state: State) => state.usedPass === pass;
  const isActive = (state: State) => state.activePass === pass;
  const wasActive = (state: State) => state.activePass === pass - 1;
  const wasUsed = (state: State) => state.usedPass === pass - 1;

  const hasChildList = (state: State) =>
    state.node.children !== null || state.childrenOf !== null;
  const additive = (state: State) => state.node.refine === "add";
  const prefetchSibling = (parent: State, child: State) =>
    loadSiblings &&
    !additive(parent) &&
    (parent.tree.prefetchSibling?.(
      child.node,
      parent.children.length,
      parent.node,
    ) ??
      true);
  const drawable = (state: State) =>
    state.node.hasContent && contentState(state) === "ready";
  /** Error-target refinement with merge hysteresis. */
  const needsDetail = (state: State) =>
    !state.node.hasContent ||
    state.error >
      (state.refinePass === pass - 1 ? state.target * merge : state.target);

  const canTraverse = (state: State): boolean => {
    if (bestFirst) return state.refinePass === pass;
    if (!needsDetail(state) || childrenOf(state).length === 0) return false;
    state.refinePass = pass;
    return true;
  };

  const retainBranch = (state: State, cacheOnly: boolean): void => {
    reset(state);
    if (!state.eligible) return;
    if (cacheOnly) state.retainPass = pass;
    else state.usedPass = pass;
    if (!state.node.hasContent && hasChildList(state)) {
      const children = childrenOf(state);
      for (const child of children) {
        if (!cacheOnly) reset(child);
        if (
          cacheOnly ||
          !state.tree.prefetchSibling ||
          child.inFrustum ||
          prefetchSibling(state, child)
        )
          retainBranch(child, cacheOnly);
      }
    }
  };

  const selectBranches = (state: State): void => {
    reset(state);
    if (!state.inFrustum) return;
    if (!canTraverse(state)) {
      state.usedPass = pass;
      return;
    }
    const children = state.children;
    let anyUsed = false;
    let anyInFrustum = false;
    for (const child of children) {
      selectBranches(child);
      anyUsed ||= isUsed(child);
      anyInFrustum ||= child.inFrustum;
    }
    if (!anyInFrustum && !additive(state)) {
      // The volume touches the view but its content lies in children that do
      // not. Keep the branch cached so it does not flicker in and out.
      state.inFrustum = false;
      state.retainPass = pass;
      for (const child of children) retainBranch(child, true);
      return;
    }
    state.usedPass = pass;
    if (anyUsed && loadSiblings && !additive(state)) {
      for (const child of children) {
        if (child.inFrustum || prefetchSibling(state, child))
          retainBranch(child, false);
      }
    }
  };

  const markLeaves = (state: State): void => {
    if (!isUsed(state)) return;
    if (!state.children.some(isUsed)) {
      state.leafPass = pass;
      return;
    }
    for (const child of state.children) markLeaves(child);
  };

  const restoreCoverage = (state: State): void => {
    reset(state);
    if (!state.eligible || !wasUsed(state)) return;
    const active = wasActive(state);
    state.usedPass = pass;
    if (active) state.activePass = pass;
    if (active && state.node.hasContent) return;
    if (hasChildList(state))
      for (const child of childrenOf(state)) restoreCoverage(child);
  };

  const hideDescendants = (state: State): void => {
    for (const child of state.children) {
      if (!isUsed(child)) continue;
      if (isActive(child)) {
        child.activePass = -1;
        child.kickedPass = pass;
      }
      hideDescendants(child);
    }
  };

  const chooseCoverage = (state: State): void => {
    if (!isUsed(state)) return;
    if (additive(state)) {
      if (state.node.hasContent) state.activePass = pass;
      if (state.leafPass !== pass)
        for (const child of state.children) chooseCoverage(child);
      return;
    }
    if (state.leafPass === pass) {
      if (contentState(state) === "failed") {
        state.readyChildrenPass = pass;
        return;
      }
      if (!state.node.hasContent) {
        if (hasChildList(state) && childrenOf(state).length === 0)
          state.readyChildrenPass = pass;
        return;
      }
      state.activePass = pass;
      if (hasChildList(state) && contentState(state) !== "ready")
        for (const child of childrenOf(state)) restoreCoverage(child);
      return;
    }
    const children = state.children;
    let allReady = children.length > 0;
    let hasReplacement = false;
    for (const child of children) {
      if (!isUsed(child)) continue;
      chooseCoverage(child);
      const ready = isActive(child) && drawable(child);
      hasReplacement ||= ready || contentState(child) !== "failed";
      if (!ready && child.readyChildrenPass !== pass) allReady = false;
    }
    if (allReady && hasReplacement) {
      state.readyChildrenPass = pass;
      return;
    }
    // A newly loaded parent may fill a gap without displacing finer coverage.
    const fillsGap = progressive && state.coverPass !== pass - 1;
    if ((wasActive(state) || fillsGap) && drawable(state)) {
      state.activePass = pass;
      hideDescendants(state);
    }
  };

  const gather = (
    state: State,
    ancestorDepth: number,
    belowSelection: boolean,
  ): void => {
    const selectedForPass = isUsed(state);
    const probing = state.costProbePass === pass;
    if (!selectedForPass && state.retainPass !== pass && !probing) return;
    used.push(state);
    state.leaf = state.leafPass === pass || probing;
    state.belowDisplayed = state.depth - ancestorDepth;
    if (probing && !selectedForPass) wanted.push(state);
    state.expanding = false;
    state.cached = !selectedForPass && !probing;
    state.history = belowSelection;
    if (selectedForPass) {
      if (!hasChildList(state) && needsDetail(state)) {
        pendingChildren.push(state);
        state.expanding = state.leaf && state.inFrustum;
      }
      if (
        state.node.hasContent &&
        (isActive(state) || state.kickedPass === pass || progressive)
      ) {
        const content = contentState(state);
        if (content === "ready") {
          if (isActive(state)) {
            state.displayedPass = pass;
            displayed.push(state);
            for (
              let ancestor: State | null = state;
              ancestor && ancestor.coverPass !== pass;
              ancestor = ancestor.parent
            )
              ancestor.coverPass = pass;
            ancestorDepth = state.depth;
          }
        } else {
          // Only displayed content stands in next pass.
          state.activePass = -1;
          if (content !== "failed") wanted.push(state);
        }
      }
    }
    for (const child of state.children)
      gather(child, ancestorDepth, belowSelection || state.leaf);
  };

  const pushCandidate = (candidate: State) => {
    let index = candidates.length;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (candidates[parent]!.score >= candidate.score) break;
      candidates[index] = candidates[parent]!;
      index = parent;
    }
    candidates[index] = candidate;
  };

  const popCandidate = (): State => {
    const best = candidates[0]!;
    const last = candidates.pop()!;
    if (!candidates.length) return best;

    let index = 0;
    while (true) {
      const left = 2 * index + 1;
      if (left >= candidates.length) break;
      const right = left + 1;
      const child =
        right < candidates.length &&
        candidates[right]!.score > candidates[left]!.score
          ? right
          : left;
      if (last.score >= candidates[child]!.score) break;
      candidates[index] = candidates[child]!;
      index = child;
    }
    candidates[index] = last;
    return best;
  };

  const contentCount = (state: State) =>
    state.node.hasContent ? state.node.count : 0;
  const triangleCount = (state: State) =>
    state.node.hasContent ? (state.node.triangles ?? 0) : 0;
  const nodeCount = (state: State) => (state.node.hasContent ? 1 : 0);

  const hasUnknownCost = (state: State, group: BudgetGroup | undefined) =>
    (group?.maxCount !== undefined || group?.maxTriangles !== undefined) &&
    state.node.hasContent &&
    state.node.costKnown === false &&
    contentState(state) !== "failed";

  /** Queue a node for refinement with its cost and score. */
  const considerRefinement = (state: State): void => {
    if (!needsDetail(state)) return;
    const group = state.tree.budgetGroup ?? budget;
    if (group && totals.get(group)?.unknownRoots && state.node.hasContent)
      return;
    const children = childrenOf(state);
    if (children.length === 0) return;
    let count = 0;
    let triangles = 0;
    let nodes = 0;
    let awaitingCost = false;
    for (const child of children) {
      reset(child);
      if (!child.eligible) continue;
      if (child.inFrustum) nodes += nodeCount(child);
      if (child.inFrustum || prefetchSibling(state, child)) {
        if (hasUnknownCost(child, group)) {
          child.costProbePass = pass;
          awaitingCost = true;
        }
        count += contentCount(child);
        triangles += triangleCount(child);
      }
    }
    if (awaitingCost) {
      if (state.node.hasContent) {
        // Fetch the whole replacement set while measuring its cost.
        for (const child of children) {
          if (
            child.eligible &&
            child.node.hasContent &&
            (child.inFrustum || prefetchSibling(state, child)) &&
            contentState(child) !== "failed"
          )
            child.costProbePass = pass;
        }
        return;
      }
      // A contentless root needs its children to provide the first coverage.
      // Reserve the budget for that coverage before spending it on refinements.
      const total = group && totals.get(group);
      if (total) total.unknownRoots = true;
    }
    const replaces = !additive(state);
    state.deltaCount = count - (replaces ? contentCount(state) : 0);
    state.deltaTriangles = triangles - (replaces ? triangleCount(state) : 0);
    state.deltaNodes = nodes - (replaces ? nodeCount(state) : 0);
    const priorityBoost =
      state.refinePass === pass - 1 ? 1 + (group?.hysteresis ?? 0) : 1;
    state.score = !state.node.hasContent
      ? Number.POSITIVE_INFINITY
      : (priorityBoost * state.error) /
        Math.max(
          1,
          group?.maxCount ? state.deltaCount : 1,
          group?.maxTriangles ? state.deltaTriangles : 1,
        );
    pushCandidate(state);
  };

  /** Best-first refinement across all trees under the shared budget. */
  const refineBestFirst = (roots: readonly State[]): void => {
    candidates.length = 0;
    for (const total of totals.values()) {
      total.count = 0;
      total.triangles = 0;
      total.nodes = 0;
      total.unknownRoots = false;
    }
    let count = 0;
    let nodes = 0;
    for (const root of roots) {
      reset(root);
      if (!root.inFrustum) continue;
      const rootCount = contentCount(root);
      const rootNodes = nodeCount(root);
      count += rootCount;
      nodes += rootNodes;
      const group = root.tree.budgetGroup ?? budget;
      if (group) {
        let total = totals.get(group);
        if (!total) {
          total = { count: 0, triangles: 0, nodes: 0, unknownRoots: false };
          totals.set(group, total);
        }
        total.count += rootCount;
        total.triangles += triangleCount(root);
        total.nodes += rootNodes;
        total.unknownRoots ||= hasUnknownCost(root, group);
      }
    }
    for (const root of roots) if (root.inFrustum) considerRefinement(root);
    while (candidates.length > 0) {
      const state = popCandidate();
      const group = state.tree.budgetGroup ?? budget;
      if (group) {
        const total = totals.get(group)!;
        if (
          state.node.hasContent &&
          (total.unknownRoots ||
            total.count + state.deltaCount > (group.maxCount ?? Infinity) ||
            total.triangles + state.deltaTriangles >
              (group.maxTriangles ?? Infinity) ||
            total.nodes + state.deltaNodes > (group.maxNodes ?? Infinity))
        )
          continue;
        total.count += state.deltaCount;
        total.triangles += state.deltaTriangles;
        total.nodes += state.deltaNodes;
      }
      count += state.deltaCount;
      nodes += state.deltaNodes;
      state.refinePass = pass;
      for (const child of state.children)
        if (child.inFrustum) considerRefinement(child);
    }
    stats.budgetCount = count;
    stats.budgetNodes = nodes;
  };

  const roots: State[] = [];
  const engine: SelectionEngine = {
    update(camera, _frame) {
      if (!dirty && lastCamera && sameSelectionCamera(lastCamera, camera)) {
        stats.skippedUpdates += 1;
        return false;
      }
      const started = now();
      const visitedBefore = stats.nodesVisited;
      lastCamera = copySelectionCamera(camera);
      dirty = false;
      pass += 1;
      view = prepareSelectionCamera(camera);
      position = view.position as readonly [number, number, number];
      displayed.clear();
      wanted.clear();
      used.clear();
      pendingChildren.clear();
      roots.length = trees.length;
      for (let i = 0; i < trees.length; i += 1) {
        const tree = trees[i]!;
        roots[i] = stateFor(
          tree.root,
          null,
          tree.errorTargetPx ?? defaultTarget,
          tree,
        );
      }
      bestFirst =
        !!budget ||
        !!options.bestFirst ||
        trees.some((tree) => !!tree.budgetGroup);
      if (bestFirst) refineBestFirst(roots);
      for (const root of roots) selectBranches(root);
      for (const root of roots) markLeaves(root);
      for (const root of roots) chooseCoverage(root);
      for (const root of roots) gather(root, -1, false);
      stats.passes += 1;
      stats.lastNodesVisited = stats.nodesVisited - visitedBefore;
      stats.lastPassMs = now() - started;
      stats.totalPassMs += stats.lastPassMs;
      return true;
    },
    invalidate() {
      dirty = true;
    },
    setTrees(next) {
      trees = next;
      totals.clear();
      dirty = true;
    },
    displayed,
    wanted,
    used,
    pendingChildren,
    isDisplayed: (key) => states.get(key)?.displayedPass === pass,
    isUsed(key) {
      const state = states.get(key);
      return !!state && (isUsed(state) || state.retainPass === pass);
    },
    selected: (key) => states.get(key),
    stats,
  };
  return engine;
};

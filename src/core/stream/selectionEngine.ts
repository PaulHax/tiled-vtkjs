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

export type Refine = "replace" | "add";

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

export type ErrorMetric = (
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

export type SelectionEngineOptions = {
  readonly trees: readonly StreamTree[];
  readonly errorTargetPx: number;
  /** Default: projected `geometricError` at the node's distance. */
  readonly errorMetric?: ErrorMetric;
  /** Mark every sibling of a used `replace` node as used. Default true. */
  readonly loadSiblings?: boolean;
  /**
   * A node refined in the previous pass stays refined until its error drops
   * below `errorTargetPx * mergeRatio`. Default 1: no hysteresis.
   */
  readonly mergeRatio?: number;
  readonly budget?: SelectionBudget;
  /** Decide refinement best-first even without a budget. */
  readonly bestFirst?: boolean;
  /**
   * Also want every used ancestor level between the displayed cut and the
   * leaves, and let a drawable one stand in for its incomplete children even
   * if it was not displayed before, so detail arrives coarse to fine.
   */
  readonly progressive?: boolean;
  readonly contentState: (node: StreamNode) => ContentState;
  readonly now?: () => number;
};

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
};

export type NodeList = {
  readonly size: number;
  get(index: number): SelectedNode;
};

export type SelectionStats = {
  readonly passes: number;
  readonly skippedUpdates: number;
  readonly nodesVisited: number;
  readonly lastNodesVisited: number;
  readonly lastPassMs: number;
  readonly totalPassMs: number;
  /** Summed count and node total of the budgeted refinement. */
  readonly budgetCount: number;
  readonly budgetNodes: number;
};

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
  readonly displayed: NodeList;
  /** Displayed or kicked nodes whose content is unloaded or loading. */
  readonly wanted: NodeList;
  /** Nodes the cache must keep: used this pass, with their ancestors. */
  readonly used: NodeList;
  /** Used nodes whose children are not known yet. */
  readonly pendingChildren: NodeList;
  isDisplayed(key: string): boolean;
  isUsed(key: string): boolean;
  selected(key: string): SelectedNode | undefined;
  readonly stats: SelectionStats;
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
  slot: number;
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
  score: number;
  deltaCount: number;
  deltaTriangles: number;
  deltaNodes: number;
};

type MutableList = NodeList & {
  items: State[];
  size: number;
  clear(): void;
  push(state: State): void;
};

const createList = (): MutableList => {
  const list: MutableList = {
    items: [],
    size: 0,
    get(index) {
      return list.items[index]!;
    },
    clear() {
      list.size = 0;
    },
    push(state) {
      if (list.size < list.items.length) list.items[list.size] = state;
      else list.items.push(state);
      list.size += 1;
    },
  };
  return list;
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

const projectedError: ErrorMetric = (node, distance, view) =>
  view.screenSpaceError(node.geometricError, distance);

export const createSelectionEngine = (
  options: SelectionEngineOptions,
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
  let distances = new Float64Array(256);
  let errors = new Float64Array(256);
  let centerOffsets = new Float64Array(256);
  const grow = (values: Float64Array) => {
    const result = new Float64Array(values.length * 2);
    result.set(values);
    return result;
  };
  const progressive = !!options.progressive;
  const now = options.now ?? (() => performance.now());
  const contentState = options.contentState;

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
  const heap = createList();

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
    let state = states.get(node.key);
    if (!state) {
      const slot = states.size;
      if (slot === distances.length) {
        distances = grow(distances);
        errors = grow(errors);
        centerOffsets = grow(centerOffsets);
      }
      state = {
        node,
        key: node.key,
        depth: parent ? parent.depth + 1 : 0,
        parent,
        inFrustum: false,
        get error() {
          return errors[this.slot]!;
        },
        set error(value) {
          errors[this.slot] = value;
        },
        get distance() {
          return distances[this.slot]!;
        },
        set distance(value) {
          distances[this.slot] = value;
        },
        get centerOffset() {
          return centerOffsets[this.slot]!;
        },
        set centerOffset(value) {
          centerOffsets[this.slot] = value;
        },
        belowDisplayed: 0,
        leaf: false,
        children: [],
        childrenOf: null,
        target,
        tree,
        slot,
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
        score: 0,
        deltaCount: 0,
        deltaTriangles: 0,
        deltaNodes: 0,
      };
      states.set(node.key, state);
    } else {
      if (state.node !== node || state.tree !== tree) {
        state.childrenOf = null;
        state.children.length = 0;
        state.expansionPass = -1;
      }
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

  const isUsed = (s: State) => s.usedPass === pass;
  const isActive = (s: State) => s.activePass === pass;
  const wasActive = (s: State) => s.activePass === pass - 1;
  const usedLastPass = (s: State) => s.usedPass === pass - 1;
  const unconditional = (s: State) => !s.node.hasContent;
  const childrenKnown = (s: State) =>
    s.node.children !== null || s.childrenOf !== null;
  const additive = (s: State) => s.node.refine === "add";
  const prefetchSibling = (parent: State, child: State) =>
    loadSiblings &&
    !additive(parent) &&
    (parent.tree.prefetchSibling?.(child.node, parent.children.length) ?? true);
  const finished = (s: State) => contentState(s.node) === "ready";
  const childReady = (s: State) => !unconditional(s) && finished(s);
  /** Error-target refinement with merge hysteresis. */
  const wantsRefinement = (s: State) =>
    unconditional(s) ||
    s.error > (s.refinePass === pass - 1 ? s.target * merge : s.target);

  const canTraverse = (s: State): boolean => {
    if (bestFirst) return s.refinePass === pass;
    if (!wantsRefinement(s) || childrenOf(s).length === 0) return false;
    s.refinePass = pass;
    return true;
  };

  const markUsedRecursively = (s: State, cacheOnly: boolean): void => {
    reset(s);
    if (!s.eligible) return;
    if (cacheOnly) s.retainPass = pass;
    else s.usedPass = pass;
    if (unconditional(s) && childrenKnown(s)) {
      const children = childrenOf(s);
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i]!;
        if (!cacheOnly) reset(child);
        if (
          cacheOnly ||
          !s.tree.prefetchSibling ||
          child.inFrustum ||
          prefetchSibling(s, child)
        )
          markUsedRecursively(child, cacheOnly);
      }
    }
  };

  const markUsedTiles = (s: State): void => {
    reset(s);
    if (!s.inFrustum) return;
    if (!canTraverse(s)) {
      s.usedPass = pass;
      return;
    }
    const children = s.children;
    let anyUsed = false;
    let anyInFrustum = false;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      markUsedTiles(child);
      anyUsed ||= isUsed(child);
      anyInFrustum ||= child.inFrustum;
    }
    if (!anyInFrustum && !additive(s)) {
      // The volume touches the view but its content lies in children that do
      // not. Keep the branch cached so it does not flicker in and out.
      s.inFrustum = false;
      s.retainPass = pass;
      for (let i = 0; i < children.length; i += 1)
        markUsedRecursively(children[i]!, true);
      return;
    }
    s.usedPass = pass;
    if (anyUsed && loadSiblings && !additive(s)) {
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i]!;
        if (child.inFrustum || prefetchSibling(s, child))
          markUsedRecursively(child, false);
      }
    }
  };

  const markLeaves = (s: State): void => {
    if (!isUsed(s)) return;
    const children = s.children;
    let anyUsed = false;
    if (s.childrenOf !== null)
      for (let i = 0; i < children.length; i += 1)
        anyUsed ||= isUsed(children[i]!);
    if (!anyUsed) {
      s.leafPass = pass;
      return;
    }
    for (let i = 0; i < children.length; i += 1) markLeaves(children[i]!);
  };

  const markPreviouslyUsed = (s: State): void => {
    reset(s);
    if (!s.eligible || !usedLastPass(s)) return;
    const active = wasActive(s);
    s.usedPass = pass;
    if (active) s.activePass = pass;
    if ((!active || unconditional(s)) && childrenKnown(s)) {
      const children = childrenOf(s);
      for (let i = 0; i < children.length; i += 1)
        markPreviouslyUsed(children[i]!);
    }
  };

  const kickActiveChildren = (s: State): void => {
    const children = s.children;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      if (!isUsed(child)) continue;
      if (isActive(child)) {
        child.activePass = -1;
        child.kickedPass = pass;
      }
      kickActiveChildren(child);
    }
  };

  const markVisible = (s: State): void => {
    if (!isUsed(s)) return;
    if (additive(s)) {
      if (!unconditional(s)) s.activePass = pass;
      if (s.leafPass !== pass) {
        const children = s.children;
        for (let i = 0; i < children.length; i += 1) markVisible(children[i]!);
      }
      return;
    }
    if (s.leafPass === pass) {
      if (contentState(s.node) === "failed") {
        s.readyChildrenPass = pass;
        return;
      }
      if (unconditional(s)) {
        if (childrenKnown(s) && childrenOf(s).length === 0)
          s.readyChildrenPass = pass;
        return;
      }
      s.activePass = pass;
      if (childrenKnown(s) && s.node.hasContent && !finished(s)) {
        const children = childrenOf(s);
        for (let i = 0; i < children.length; i += 1)
          markPreviouslyUsed(children[i]!);
      }
      return;
    }
    const children = s.children;
    let allReady = children.length > 0;
    let hasReplacement = false;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      markVisible(child);
      if (!isUsed(child)) continue;
      const ready = isActive(child) && childReady(child);
      hasReplacement ||= ready || contentState(child.node) !== "failed";
      if (!ready && child.readyChildrenPass !== pass) allReady = false;
    }
    if (allReady && hasReplacement) s.readyChildrenPass = pass;
    else if (
      childReady(s) &&
      (wasActive(s) ||
        // A newly loaded parent may fill a hole, but never replaces finer
        // content that was on screen last pass.
        (progressive &&
          s.coverPass !== pass - 1 &&
          contentState(s.node) === "ready"))
    ) {
      s.activePass = pass;
      kickActiveChildren(s);
    }
  };

  const collect = (s: State, displayedDepth: number): void => {
    const nodeUsed = isUsed(s);
    const probing = s.costProbePass === pass;
    if (!nodeUsed && s.retainPass !== pass && !probing) return;
    used.push(s);
    s.leaf = s.leafPass === pass || probing;
    s.belowDisplayed = s.depth - displayedDepth;
    if (probing && !nodeUsed) wanted.push(s);
    if (nodeUsed) {
      if (!childrenKnown(s) && wantsRefinement(s)) pendingChildren.push(s);
      if (
        s.node.hasContent &&
        (isActive(s) || s.kickedPass === pass || progressive)
      ) {
        const content = contentState(s.node);
        if (content === "ready") {
          if (isActive(s)) {
            s.displayedPass = pass;
            displayed.push(s);
            for (
              let a: State | null = s;
              a && a.coverPass !== pass;
              a = a.parent
            )
              a.coverPass = pass;
            displayedDepth = s.depth;
          }
        } else {
          // Only displayed content stands in next pass.
          s.activePass = -1;
          if (content !== "failed") wanted.push(s);
        }
      }
    }
    if (s.childrenOf === null) return;
    const children = s.children;
    for (let i = 0; i < children.length; i += 1)
      collect(children[i]!, displayedDepth);
  };

  // Max-heap on `score` over `heap.items[0..size)`.
  const heapPush = (s: State): void => {
    heap.push(s);
    const items = heap.items;
    let i = heap.size - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (items[p]!.score >= items[i]!.score) break;
      const swap = items[p]!;
      items[p] = items[i]!;
      items[i] = swap;
      i = p;
    }
  };
  const heapPop = (): State => {
    const items = heap.items;
    const top = items[0]!;
    heap.size -= 1;
    if (heap.size > 0) {
      items[0] = items[heap.size]!;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1,
          r = l + 1;
        let m = i;
        if (l < heap.size && items[l]!.score > items[m]!.score) m = l;
        if (r < heap.size && items[r]!.score > items[m]!.score) m = r;
        if (m === i) break;
        const swap = items[m]!;
        items[m] = items[i]!;
        items[i] = swap;
        i = m;
      }
    }
    return top;
  };

  const ownCount = (s: State) => (s.node.hasContent ? s.node.count : 0);
  const ownTriangles = (s: State) =>
    s.node.hasContent ? (s.node.triangles ?? 0) : 0;
  const ownNodes = (s: State) => (s.node.hasContent ? 1 : 0);

  const hasUnknownCost = (s: State, group: BudgetGroup | undefined) =>
    (group?.maxCount !== undefined || group?.maxTriangles !== undefined) &&
    s.node.hasContent &&
    s.node.costKnown === false &&
    contentState(s.node) !== "failed";

  /** Queue a node for refinement with its cost and score. */
  const offer = (s: State): void => {
    if (!wantsRefinement(s)) return;
    const group = s.tree.budgetGroup ?? budget;
    if (group && totals.get(group)?.unknownRoots && s.node.hasContent) return;
    const children = childrenOf(s);
    if (children.length === 0) return;
    let count = 0;
    let triangles = 0;
    let nodes = 0;
    let discoveringCost = false;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      reset(child);
      if (!child.eligible) continue;
      if (child.inFrustum) nodes += ownNodes(child);
      if (child.inFrustum || prefetchSibling(s, child)) {
        if (hasUnknownCost(child, group)) {
          child.costProbePass = pass;
          discoveringCost = true;
        }
        count += ownCount(child);
        triangles += ownTriangles(child);
      }
    }
    if (discoveringCost) {
      if (!unconditional(s)) return;
      // A contentless root needs its children to provide the first coverage.
      // Reserve the budget for that coverage before spending it on refinements.
      const total = group && totals.get(group);
      if (total) total.unknownRoots = true;
    }
    const replaces = !additive(s);
    s.deltaCount = count - (replaces ? ownCount(s) : 0);
    s.deltaTriangles = triangles - (replaces ? ownTriangles(s) : 0);
    s.deltaNodes = nodes - (replaces ? ownNodes(s) : 0);
    const kept = s.refinePass === pass - 1 ? 1 + (group?.hysteresis ?? 0) : 1;
    s.score = unconditional(s)
      ? Number.POSITIVE_INFINITY
      : (kept * s.error) /
        Math.max(
          1,
          group?.maxCount ? s.deltaCount : 1,
          group?.maxTriangles ? s.deltaTriangles : 1,
        );
    heapPush(s);
  };

  /** Best-first refinement across all trees under the shared budget. */
  const refineBestFirst = (roots: readonly State[]): void => {
    heap.clear();
    for (const total of totals.values()) {
      total.count = 0;
      total.triangles = 0;
      total.nodes = 0;
      total.unknownRoots = false;
    }
    let count = 0;
    let nodes = 0;
    for (let i = 0; i < roots.length; i += 1) {
      const root = roots[i]!;
      reset(root);
      if (!root.inFrustum) continue;
      const rootCount = ownCount(root);
      const rootNodes = ownNodes(root);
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
        total.triangles += ownTriangles(root);
        total.nodes += rootNodes;
        total.unknownRoots ||= hasUnknownCost(root, group);
      }
    }
    for (const root of roots) if (root.inFrustum) offer(root);
    while (heap.size > 0) {
      const s = heapPop();
      const group = s.tree.budgetGroup ?? budget;
      if (group && !unconditional(s)) {
        const total = totals.get(group)!;
        if (
          total.unknownRoots ||
          total.count + s.deltaCount > (group.maxCount ?? Infinity) ||
          total.triangles + s.deltaTriangles >
            (group.maxTriangles ?? Infinity) ||
          total.nodes + s.deltaNodes > (group.maxNodes ?? Infinity)
        )
          continue;
      }
      if (group) {
        const total = totals.get(group)!;
        total.count += s.deltaCount;
        total.triangles += s.deltaTriangles;
        total.nodes += s.deltaNodes;
      }
      count += s.deltaCount;
      nodes += s.deltaNodes;
      s.refinePass = pass;
      const children = s.children;
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i]!;
        if (child.inFrustum) offer(child);
      }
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
      for (let i = 0; i < roots.length; i += 1) markUsedTiles(roots[i]!);
      for (let i = 0; i < roots.length; i += 1) markLeaves(roots[i]!);
      for (let i = 0; i < roots.length; i += 1) markVisible(roots[i]!);
      for (let i = 0; i < roots.length; i += 1) collect(roots[i]!, -1);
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
      const s = states.get(key);
      return !!s && (s.usedPass === pass || s.retainPass === pass);
    },
    selected: (key) => states.get(key),
    stats,
  };
  return engine;
};

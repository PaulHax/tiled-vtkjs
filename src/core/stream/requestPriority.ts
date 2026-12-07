import type { SelectedNode } from "./selectionEngine";

export type RequestSchedule = "all" | "skip" | "adaptive";

/**
 * A negative class drops the request. Adaptive intermediates follow every
 * leaf and nearest fallback, so they can only use otherwise idle slots.
 */
export const requestPriorityClass = (
  node: SelectedNode,
  schedule: RequestSchedule,
  childLoaded: (key: string) => boolean,
): number => {
  if (schedule === "all" || node.leaf || node.belowDisplayed === 1) return 1;
  if (schedule === "skip") return -1;
  const children = node.node.children;
  return children?.length &&
    children.every((child) => !child.hasContent || childLoaded(child.key))
    ? -1
    : 0;
};

const schedule: RequestSchedule = "all";

export const selectionRequestRank = (
  node: SelectedNode,
  order: number,
  isReady: (key: string) => boolean,
): number => {
  const priority = requestPriorityClass(node, schedule, isReady);
  return priority <= 0 ? priority : 1 / (1 + order);
};

/** Details below ready coverage wait until the cache can make room. */
export const mayRequestUnderCacheLimit = (
  { belowDisplayed, depth }: Pick<SelectedNode, "belowDisplayed" | "depth">,
  saturated: boolean,
): boolean => !saturated || belowDisplayed > depth;

import type { SelectedNode } from "./selectionEngine";

export const selectionRequestRank = (order: number): number => 1 / (1 + order);

/** Details below ready coverage wait until the cache can make room. */
export const mayRequestUnderCacheLimit = (
  { belowDisplayed, depth }: Pick<SelectedNode, "belowDisplayed" | "depth">,
  saturated: boolean,
): boolean => !saturated || belowDisplayed > depth;

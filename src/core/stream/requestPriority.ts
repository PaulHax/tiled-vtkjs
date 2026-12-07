import type { SelectedNode } from "./selectionEngine";

export const selectionRequestRank = (order: number): number => 1 / (1 + order);

/** Cover the view and finish its replacement cut even when both cuts overlap in memory. */
export const mayRequestUnderCacheLimit = (
  {
    belowDisplayed,
    depth,
    leaf,
  }: Pick<SelectedNode, "belowDisplayed" | "depth" | "leaf">,
  saturated: boolean,
): boolean => !saturated || leaf || belowDisplayed > depth;

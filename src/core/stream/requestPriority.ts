import { compareWanted, type SelectedNode } from "./selectionEngine";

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

const replacementError = ({ parent, error, centerOffset }: SelectedNode) =>
  parent
    ? parent.error / (1 + parent.centerOffset)
    : error / (1 + centerOffset);

/** Complete coarse coverage first, then give the most visible refinement group
 * priority. Ranking its siblings together lets the whole group replace their
 * fallback instead of spending the request slots on unrelated depth levels. */
export const compareReplacementRequests = (
  a: SelectedNode,
  b: SelectedNode,
): number => {
  const aUncovered = a.belowDisplayed > a.depth;
  const bUncovered = b.belowDisplayed > b.depth;
  return (
    Number(bUncovered) - Number(aUncovered) ||
    (aUncovered
      ? a.depth - b.depth
      : replacementError(b) - replacementError(a)) ||
    compareWanted(a, b)
  );
};

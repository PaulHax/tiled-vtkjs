/** Index a cut under every strict ancestor, leaving the hierarchy to its source. */
export const indexCoverageDescendants = <T>(
  cut: readonly T[],
  ancestors: (entry: T) => Iterable<string>,
): Map<string, T[]> => {
  const descendants = new Map<string, T[]>();
  for (const entry of cut) {
    for (const id of ancestors(entry)) {
      const group = descendants.get(id);
      if (group) group.push(entry);
      else descendants.set(id, [entry]);
    }
  }
  return descendants;
};

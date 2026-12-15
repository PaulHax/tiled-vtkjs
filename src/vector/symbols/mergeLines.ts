/**
 * Label stitching based on src/symbol/merge_lines.ts.
 * MapLibre GL JS 6.19.0, Copyright (c) 2023, MapLibre contributors.
 * Includes Mapbox GL JS v1.13, Copyright (c) 2020, Mapbox.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

/** Each path stores interleaved x and y. */
export type MergeableLine = {
  readonly text?: string;
  readonly lines: readonly (readonly number[])[];
};

type SegmentGroup = { readonly points: readonly number[]; next?: SegmentGroup };

type MergedLines<T> = {
  readonly feature: T;
  first: SegmentGroup;
  last: SegmentGroup;
  absorbed?: boolean;
};

const endpointKey = (text: string, points: readonly number[], end: boolean) => {
  const itemIndex = end ? points.length - 2 : 0;
  return text + ":" + points[itemIndex] + ":" + points[itemIndex + 1];
};

const join = (first: SegmentGroup): number[] => {
  const vertices = [...first.points];
  for (let block = first.next; block; block = block.next)
    for (let itemIndex = 2; itemIndex < block.points.length; itemIndex++)
      vertices.push(block.points[itemIndex]!);
  return vertices;
};

/** Join the first paths where both endpoint and text agree. */
export const mergeLines = <T extends MergeableLine>(
  mapFeatures: readonly T[],
): T[] => {
  const left = new Map<string, number>();
  const right = new Map<string, number>();
  const joinedLines: MergedLines<T>[] = [];

  const rightToLeft = (
    leftKey: string,
    rightKey: string,
    pathLine: MergedLines<T>,
  ): number => {
    const itemIndex = right.get(leftKey)!;
    right.delete(leftKey);
    right.set(rightKey, itemIndex);
    const target = joinedLines[itemIndex]!;
    target.last.next = pathLine.first;
    target.last = pathLine.last;
    return itemIndex;
  };

  const leftToRight = (
    leftKey: string,
    rightKey: string,
    pathLine: MergedLines<T>,
  ): number => {
    const itemIndex = left.get(rightKey)!;
    left.delete(rightKey);
    left.set(leftKey, itemIndex);
    const target = joinedLines[itemIndex]!;
    pathLine.last.next = target.first;
    target.first = pathLine.first;
    return itemIndex;
  };

  for (const mapFeature of mapFeatures) {
    const firstLine = mapFeature.lines[0];
    const chunk: SegmentGroup = { points: firstLine ?? [] };
    const pathLine: MergedLines<T> = {
      feature: mapFeature,
      first: chunk,
      last: chunk,
    };
    const content = mapFeature.text;
    if (!content || !firstLine || firstLine.length < 2) {
      joinedLines.push(pathLine);
      continue;
    }
    const leftKey = endpointKey(content, firstLine, false);
    const rightKey = endpointKey(content, firstLine, true);
    const before = right.get(leftKey);
    const after = left.get(rightKey);
    if (before !== undefined && after !== undefined && before !== after) {
      const into = leftToRight(leftKey, rightKey, pathLine);
      const index = rightToLeft(leftKey, rightKey, joinedLines[into]!);
      left.delete(leftKey);
      right.delete(rightKey);
      right.set(
        endpointKey(content, joinedLines[index]!.last.points, true),
        index,
      );
      joinedLines[into]!.absorbed = true;
    } else if (before !== undefined) rightToLeft(leftKey, rightKey, pathLine);
    else if (after !== undefined) leftToRight(leftKey, rightKey, pathLine);
    else {
      const index = joinedLines.push(pathLine) - 1;
      left.set(leftKey, index);
      right.set(rightKey, index);
    }
  }

  return joinedLines.flatMap((line) =>
    line.absorbed
      ? []
      : line.first.next
        ? [
            {
              ...line.feature,
              lines: [join(line.first), ...line.feature.lines.slice(1)],
            },
          ]
        : [line.feature],
  );
};

import { describe, expect, it } from "vitest";

import { mergeLines } from "./mergeLines";

/** Rows contain the label followed by x coordinates. */
const mapFeatures = (paths: readonly (readonly [string, ...number[]])[]) =>
  paths.map(([content, ...xs]) => ({
    text: content,
    lines: [xs.flatMap((localX) => [localX, 0])],
  }));

describe("mergeLines", () => {
  it("joins equal labels at a common endpoint", () => {
    expect(
      mergeLines(
        mapFeatures([
          ["a", 0, 1, 2],
          ["b", 4, 5, 6],
          ["a", 8, 9],
          ["a", 2, 3, 4],
          ["a", 6, 7, 8],
          ["a", 5, 6],
        ]),
      ),
    ).toEqual(
      mapFeatures([
        ["a", 0, 1, 2, 3, 4],
        ["b", 4, 5, 6],
        ["a", 5, 6, 7, 8, 9],
      ]),
    );
  });

  it("links two existing lines", () => {
    expect(
      mergeLines(
        mapFeatures([
          ["a", 0, 1, 2],
          ["a", 4, 5, 6],
          ["a", 2, 3, 4],
        ]),
      ),
    ).toEqual(mapFeatures([["a", 0, 1, 2, 3, 4, 5, 6]]));
  });

  it("closes a chain at its start", () => {
    expect(
      mergeLines(
        mapFeatures([
          ["a", 0, 1, 2],
          ["a", 2, 3, 4],
          ["a", 4, 0],
        ]),
      ),
    ).toEqual(mapFeatures([["a", 0, 1, 2, 3, 4, 0]]));
  });

  it("joins a chain in any input order", () => {
    const chain = mapFeatures([["a", 0, 1, 2, 3, 4, 5]]);
    for (const order of [
      [0, 1, 2, 3, 4],
      [4, 3, 2, 1, 0],
      [0, 2, 4, 1, 3],
    ])
      expect(
        mergeLines(
          order.map((begin) => ({
            text: "a",
            lines: [[begin, 0, begin + 1, 0]],
          })),
        ),
      ).toEqual(chain);
  });

  it("retains unlabelled features and the receiver's other paths", () => {
    const unlabelled = { lines: [[0, 0, 1, 0]] };
    const isPoint = { text: "a", lines: [] };
    const multiline = {
      text: "a",
      lines: [
        [1, 0, 2, 0],
        [9, 9, 8, 8],
      ],
    };
    const initial = { text: "a", lines: [[0, 0, 1, 0]] };
    expect(mergeLines([unlabelled, isPoint, multiline, initial])).toEqual([
      unlabelled,
      isPoint,
      {
        text: "a",
        lines: [
          [0, 0, 1, 0, 2, 0],
          [9, 9, 8, 8],
        ],
      },
    ]);
    // Secondary paths stay with the destination.
    expect(mergeLines([initial, multiline])).toEqual([
      { text: "a", lines: [[0, 0, 1, 0, 2, 0]] },
    ]);
    expect(initial.lines).toEqual([[0, 0, 1, 0]]);
  });
});

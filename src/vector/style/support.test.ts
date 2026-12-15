import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SUPPORTED_LAYER_TYPES, SUPPORTED_PROPERTIES } from "./support";

const guide = readFileSync(
  resolve(import.meta.dirname, "../../../docs/modules.md"),
  "utf8",
);
const fieldNames = (content: string) =>
  [...content.matchAll(/`([a-z-]+)`/g)]
    .map(([, fieldName]) => fieldName!)
    .sort();

describe("MapLibre support tables", () => {
  const table = guide.slice(
    guide.indexOf("### Style support"),
    guide.indexOf("### Place text and icons"),
  );
  const layers = new Map(
    table
      .split("\n")
      .filter((line) => line.startsWith("| `"))
      .map((line) => {
        const [type, paintSpec, layoutSpec] = line
          .split("|")
          .slice(1, 4)
          .map((cell) => cell.trim());
        return [
          fieldNames(type!)[0]!,
          { paint: paintSpec!, layout: layoutSpec! },
        ];
      }),
  );

  it("lists every drawable layer type", () => {
    expect([...layers.keys()].sort()).toEqual(
      [...SUPPORTED_LAYER_TYPES].sort(),
    );
  });

  it("lists the paint settings used for drawing", () => {
    for (const kind of SUPPORTED_LAYER_TYPES)
      expect(fieldNames(layers.get(kind)!.paint)).toEqual(
        [...SUPPORTED_PROPERTIES[kind].paint].sort(),
      );
  });

  it("lists layout settings for geometry and labels", () => {
    for (const kind of SUPPORTED_LAYER_TYPES.filter((t) => t !== "symbol"))
      expect(fieldNames(layers.get(kind)!.layout)).toEqual(
        [...SUPPORTED_PROPERTIES[kind].layout].sort(),
      );
    const documented = guide.slice(
      guide.indexOf("`symbol-placement`"),
      guide.indexOf("### Limits"),
    );
    expect([...fieldNames(documented), "visibility"].sort()).toEqual(
      [...SUPPORTED_PROPERTIES.symbol.layout].sort(),
    );
  });
});

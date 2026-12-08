import { describe, expect, it } from "vitest";
import { regionBounds } from "../regionBounds";
import { parseTileset } from "../tilesetSource";
import { parseSubtree } from "../subtree";
import {
  implicitBounds,
  implicitTileId,
  materializeImplicitRoot,
} from "./implicitTileset";

describe("implicit coordinate bounds", () => {
  it("subdivides oriented boxes along the authored axes and keeps quadtree height intact", () => {
    const box = {
      center: [11, 23, 37],
      halfAxes: [0, 4, 0, -6, 0, 0, 2, 0, 8],
    } as const;
    expect(implicitBounds(box, { level: 1, x: 1, y: 0 })).toEqual({
      center: [14, 25, 37],
      halfAxes: [0, 2, 0, -3, 0, 0, 2, 0, 8],
    });
    expect(implicitBounds(box, { level: 1, x: 1, y: 0, z: 1 })).toEqual({
      center: [15, 25, 41],
      halfAxes: [0, 2, 0, -3, 0, 0, 1, 0, 4],
    });
  });

  it("splits antimeridian regions, with height subdivision only in an octree", () => {
    const region = [3, -0.25, -3, 0.25, 10, 90] as const;
    const volume = { region, bounds: regionBounds(region) };
    const east = implicitBounds(volume, { level: 1, x: 1, y: 0, z: 1 });
    const west = implicitBounds(volume, { level: 1, x: 0, y: 1 });
    expect(east).toMatchObject({ region: [Math.PI, -0.25, -3, 0, 50, 90] });
    expect(west).toMatchObject({ region: [3, 0, Math.PI, 0.25, 10, 90] });
  });

  it("keeps octree ids exact beyond signed integer coordinates", () => {
    const high = 2 ** 53 - 1;
    expect(
      implicitTileId({ level: 53, x: high, y: 0, z: high }, "root/1"),
    ).toBe("root/1" + "/5".repeat(53));
  });

  it("materializes only selected paths in a constant-available large subtree", () => {
    const source = parseTileset(
      {
        asset: { version: "1.1" },
        geometricError: 10,
        root: {
          refine: "ADD",
          geometricError: 10,
          boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
          implicitTiling: {
            subdivisionScheme: "OCTREE",
            subtreeLevels: 17,
            availableLevels: 54,
            subtrees: { uri: "{level}/{x}/{y}/{z}" },
          },
        },
      },
      { documentUrl: "https://example.test/tileset.json" },
    );
    const parsed = parseSubtree(
      new TextEncoder().encode(
        JSON.stringify({
          tileAvailability: { constant: 1 },
          childSubtreeAvailability: { constant: 1 },
        }),
      ).buffer,
      { scheme: "OCTREE", levels: 17, contentCount: 0 },
    );
    const seen: string[] = [];
    const root = materializeImplicitRoot(
      source.root,
      source.root.implicitTiling!,
      new Map([["root/@subtree/0/0/0/0", parsed]]),
      () => false,
      (tile) => {
        seen.push(tile.id);
      },
    );
    expect(seen).toEqual(["root"]);
    expect(root.children[7]?.id).toBe("root/7");
    expect(root.children[7]?.children[1]?.id).toBe("root/7/1");
    expect(seen).toHaveLength(17);
  });
});

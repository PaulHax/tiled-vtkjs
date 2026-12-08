/** Tilesets for the selection simulator: a synthetic city and repo fixtures. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createTiles3dFixtureTileset } from "../../scripts/generateTiles3dFixture.mjs";
import { IDENTITY, invert } from "../../src/core/mat4";
import { parseSubtree } from "../../src/tiles3d/subtree";
import {
  parseTileset,
  type TilesetTile,
} from "../../src/tiles3d/tilesetSource";
import { fixtureHierarchy } from "./implicitHierarchy";
import type { SubtreeHierarchyState } from "./baselineTraversal";
import { createRandom, hashString } from "./prng";

export type Vec3 = readonly [number, number, number];

export type SimTileset = {
  readonly name: string;
  /** Root given to the current traversal: the document root when implicit. */
  readonly traversalRoot: TilesetTile;
  readonly subtrees: SubtreeHierarchyState | null;
  /** Fully materialized root for the selector and the metrics. */
  readonly root: TilesetTile;
  readonly modelMatrix: readonly number[];
  readonly tileById: ReadonlyMap<string, TilesetTile>;
  readonly parentOf: ReadonlyMap<string, TilesetTile>;
  readonly bytes: ReadonlyMap<string, number>;
  readonly splats: ReadonlyMap<string, number>;
  /** Scene-space focus used to scale camera paths. */
  readonly focus: Vec3;
  readonly size: number;
};

const index = (root: TilesetTile) => {
  const tileById = new Map<string, TilesetTile>();
  const parentOf = new Map<string, TilesetTile>();
  const walk = (tile: TilesetTile, parent: TilesetTile | null): void => {
    tileById.set(tile.id, tile);
    if (parent) parentOf.set(tile.id, parent);
    for (const child of tile.children) walk(child, tile);
  };
  walk(root, null);
  return { tileById, parentOf };
};

export const depthOf = (id: string): number => {
  let depth = 0;
  for (let i = 0; i < id.length; i += 1) if (id[i] === "/") depth += 1;
  return depth;
};

const contentSizes = (
  tileById: ReadonlyMap<string, TilesetTile>,
  seed: number,
  leafBytes: number,
  innerBytes: number,
) => {
  const bytes = new Map<string, number>();
  const splats = new Map<string, number>();
  for (const [id, tile] of tileById) {
    if (tile.contents.length === 0) continue;
    const random = createRandom(hashString(id, seed));
    const base = tile.children.length ? innerBytes : leafBytes;
    const size = Math.round(base * random.logNormal(0.4));
    bytes.set(id, size);
    splats.set(id, Math.round(size / 32));
  }
  return { bytes, splats };
};

export type CityOptions = {
  readonly seed?: number;
  readonly extent?: number;
};

/**
 * A quadtree city: deep around a downtown, shallow at the edges. Geometric
 * error is a sixteenth of the cell size; leaves have zero error. Bounding
 * boxes follow a height field. About 3% of inner tiles are contentless.
 */
export const syntheticCity = (options: CityOptions = {}): SimTileset => {
  const seed = options.seed ?? 7;
  const extent = options.extent ?? 8192;
  const downtown: Vec3 = [800, -400, 0];
  const random = createRandom(seed);
  const height = (x: number, y: number): number => {
    const d = Math.hypot(x - downtown[0], y - downtown[1]);
    return (
      25 + 220 * Math.exp(-((d / 700) ** 2)) + 40 * Math.exp(-((d / 2200) ** 2))
    );
  };
  const maxDepth = (x: number, y: number): number => {
    const d = Math.hypot(x - downtown[0], y - downtown[1]);
    return d < 500 ? 8 : d < 1300 ? 7 : d < 2600 ? 6 : 5;
  };
  const build = (
    id: string,
    level: number,
    x: number,
    y: number,
    size: number,
  ): TilesetTile => {
    const children: TilesetTile[] = [];
    // Subdivide while any part of the cell wants more depth.
    const half = size / 2;
    const nearest = (cx: number, cy: number) => [
      Math.min(Math.max(downtown[0], cx - half), cx + half),
      Math.min(Math.max(downtown[1], cy - half), cy + half),
    ];
    const [nx, ny] = nearest(x, y);
    if (level < maxDepth(nx!, ny!)) {
      for (let q = 0; q < 4; q += 1) {
        const cx = x + (q & 1 ? 1 : -1) * (size / 4);
        const cy = y + (q & 2 ? 1 : -1) * (size / 4);
        children.push(build(`${id}/${q}`, level + 1, cx, cy, size / 2));
      }
    }
    let top = 0;
    for (const [sx, sy] of [
      [0, 0],
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ] as const)
      top = Math.max(top, height(x + (sx * size) / 2, y + (sy * size) / 2));
    const contentless =
      level >= 2 && children.length > 0 && random.next() < 0.03;
    const tile: TilesetTile = {
      id,
      geometricError: children.length ? size / 16 : 0,
      boundingVolume: {
        center: [x, y, top / 2],
        halfAxes: [half, 0, 0, 0, half, 0, 0, 0, Math.max(top / 2, 1)],
      },
      transform: IDENTITY,
      worldTransform: IDENTITY,
      refine: "replace",
      contents: contentless ? [] : [{ uri: `${id}.glb`, path: "content.uri" }],
      children,
    };
    return tile;
  };
  const root = build("root", 0, 0, 0, extent);
  const { tileById, parentOf } = index(root);
  const { bytes, splats } = contentSizes(tileById, seed, 220_000, 450_000);
  return {
    name: "city",
    traversalRoot: root,
    subtrees: null,
    root,
    modelMatrix: IDENTITY,
    tileById,
    parentOf,
    bytes,
    splats,
    focus: downtown,
    size: extent,
  };
};

/** The explicit generated fixture, placed in its root's local frame. */
export const generatedFixture = (): SimTileset => {
  const source = parseTileset(createTiles3dFixtureTileset(), {
    documentUrl: "https://example.test/fixture/tileset.json",
  });
  const modelMatrix = invert(source.root.worldTransform)!;
  const { tileById, parentOf } = index(source.root);
  const { bytes, splats } = contentSizes(tileById, 11, 300_000, 500_000);
  return {
    name: "generated-fixture",
    traversalRoot: source.root,
    subtrees: null,
    root: source.root,
    modelMatrix,
    tileById,
    parentOf,
    bytes,
    splats,
    focus: [0, 0, 0],
    size: 112,
  };
};

/** The implicit quadtree fixture with its one subtree already available. */
export const implicitFixture = (): SimTileset => {
  const directory = fileURLToPath(
    new URL("../fixtures/tiles3d-implicit/", import.meta.url),
  );
  const document = JSON.parse(
    readFileSync(`${directory}tileset.json`, "utf8"),
  ) as unknown;
  const source = parseTileset(document, {
    documentUrl: "https://example.test/implicit/tileset.json",
  });
  const descriptor = source.root.implicitTiling!;
  const bytes0 = readFileSync(`${directory}subtrees/0/0/0.subtree`);
  const parsed = parseSubtree(
    bytes0.buffer.slice(
      bytes0.byteOffset,
      bytes0.byteOffset + bytes0.byteLength,
    ) as ArrayBuffer,
    {
      scheme: descriptor.subdivisionScheme,
      levels: descriptor.subtreeLevels,
      contentCount: descriptor.contentTemplates.length,
      schema: descriptor.metadataSchema,
    },
  );
  const subtrees: SubtreeHierarchyState = {
    revision: "r1",
    configGeneration: 1,
    entries: [
      {
        id: "root/@subtree/0/0/0",
        url: descriptor.subtreeUriTemplate,
        status: "ready",
        attempt: 1,
      },
    ],
    subtreeById: new Map([["root/@subtree/0/0/0", parsed]]),
  };
  const hierarchy = fixtureHierarchy(source.root, subtrees.subtreeById);
  const modelMatrix = invert(source.root.worldTransform)!;
  const { tileById, parentOf } = index(hierarchy.root);
  const { bytes, splats } = contentSizes(tileById, 13, 400_000, 600_000);
  const box = source.root.boundingVolume as {
    center: Vec3;
    halfAxes: readonly number[];
  };
  return {
    name: "implicit-fixture",
    traversalRoot: source.root,
    subtrees,
    root: hierarchy.root,
    modelMatrix,
    tileById,
    parentOf,
    bytes,
    splats,
    focus: box.center,
    size: 2 * Math.max(Math.abs(box.halfAxes[0]!), Math.abs(box.halfAxes[4]!)),
  };
};

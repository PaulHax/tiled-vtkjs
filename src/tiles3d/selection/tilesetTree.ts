/**
 * Presents a 3D Tiles hierarchy (explicit, or implicit once materialized) as
 * selection-engine nodes: world volumes from accumulated tile transforms,
 * world-space geometric error, REPLACE refinement, and unknown implicit
 * subtrees as nodes whose children are pending.
 */

import { IDENTITY, multiply } from "../../core/mat4";
import type { StreamNode } from "../../core/stream/selectionEngine";
import {
  createTileVolume,
  TILE_VOLUME_FLOATS,
} from "../../core/stream/tileVolume";
import type { GeometricErrorScale } from "../tilesetSource";
import { encloseTilesetVolume, type TilesetTile } from "../tilesetSource";

export type TilesetTreeOptions = {
  readonly root: TilesetTile;
  readonly placed?: PlacedTileset;
  /** Caller-owned anchor x tileset-to-scene transform. */
  readonly modelMatrix?: readonly number[];
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly bytes?: (tile: TilesetTile) => number;
  /** Primitive count of a tile's content, for count budgets. */
  readonly count?: (tile: TilesetTile) => number;
  readonly triangles?: (tile: TilesetTile) => number;
  readonly costKnown?: (tile: TilesetTile) => boolean;
  /** Tiles whose children are not known yet, such as unloaded subtrees. */
  readonly childrenPending?: (tile: TilesetTile) => boolean;
  /** Prefix that keeps keys unique when trees share one engine. */
  readonly keyPrefix?: string;
};

export type TilesetTree = {
  readonly root: StreamNode;
  tileOf(key: string): TilesetTile | undefined;
};

const columnScale = (m: readonly number[], column: number): number =>
  Math.hypot(m[column * 4]!, m[column * 4 + 1]!, m[column * 4 + 2]!);

type PlacedTile = Pick<StreamNode, "volume" | "geometricError">;

const placeTile = (
  tile: TilesetTile,
  model: readonly number[],
  transform: readonly number[],
  scaleMode: GeometricErrorScale,
): PlacedTile => {
  const local = tile.boundingVolume;
  const scale = Math.max(
    columnScale(transform, 0),
    columnScale(transform, 1),
    scaleMode === "horizontal" ? 0 : columnScale(transform, 2),
  );
  return {
    volume: createTileVolume(
      encloseTilesetVolume(local),
      "region" in local ? model : transform,
      "radius" in local,
    ),
    geometricError: tile.geometricError * scale,
  };
};

const PLACED_TILE_FLOATS = 3 + TILE_VOLUME_FLOATS;
const NEXT_SUBTREE = 2;

export type PlacedTileset = Float64Array<ArrayBuffer>;

export const placeTileset = (
  root: TilesetTile,
  tileCount: number,
  model: readonly number[],
  scaleMode: GeometricErrorScale,
): PlacedTileset => {
  const packed = new Float64Array(tileCount * PLACED_TILE_FLOATS);
  const pack = (tile: TilesetTile, offset: number): number => {
    const placed = placeTile(
      tile,
      model,
      multiply(model, tile.worldTransform),
      scaleMode,
    );
    packed[offset] = placed.geometricError;
    packed[offset + 1] = Number(placed.volume.sphere);
    packed.set(placed.volume.data, offset + 3);
    let next = offset + PLACED_TILE_FLOATS;
    for (const child of tile.children) next = pack(child, next);
    packed[offset + NEXT_SUBTREE] = next;
    return next;
  };
  pack(root, 0);
  return packed;
};

const packedTree = (
  options: TilesetTreeOptions,
  packed: PlacedTileset,
): TilesetTree => {
  const prefix = options.keyPrefix ?? "";
  const tiles = new Map<string, TilesetTile>();
  const build = (tile: TilesetTile, offset: number): StreamNode => {
    const key = prefix + tile.id;
    tiles.set(key, tile);
    const data = packed.subarray(offset + 3, offset + PLACED_TILE_FLOATS);
    let children: readonly StreamNode[] | undefined;
    return {
      key,
      geometricError: packed[offset]!,
      volume: {
        data,
        sphere: packed[offset + 1] === 1,
        center: [data[0]!, data[1]!, data[2]!],
      },
      refine: "replace",
      hasContent: tile.contentUrl !== undefined,
      get count() {
        return options.count?.(tile) ?? 0;
      },
      get triangles() {
        return options.triangles?.(tile) ?? 0;
      },
      get costKnown() {
        return options.costKnown?.(tile) ?? true;
      },
      bytes: options.bytes?.(tile) ?? 0,
      get children() {
        // The sibling offset skips the previous child's unopened subtree.
        let childOffset = offset + PLACED_TILE_FLOATS;
        return (children ??= tile.children.map((child) => {
          const node = build(child, childOffset);
          childOffset = packed[childOffset + NEXT_SUBTREE]!;
          return node;
        }));
      },
    };
  };
  return { root: build(options.root, 0), tileOf: (key) => tiles.get(key) };
};

/**
 * Nodes are cached per tile object, so rebuilding after an implicit subtree
 * arrives reuses every node whose tile did not change.
 */
export const createTilesetTreeBuilder = () => {
  let cache = new WeakMap<TilesetTile, StreamNode>();
  let placedBy: readonly number[] = IDENTITY;
  return (options: TilesetTreeOptions): TilesetTree => {
    if (options.placed) return packedTree(options, options.placed);
    const model = options.modelMatrix ?? IDENTITY;
    if (model.some((value, i) => value !== placedBy[i])) {
      cache = new WeakMap();
      placedBy = Array.from(model);
    }
    const scaleMode = options.geometricErrorScale ?? "maximum";
    const prefix = options.keyPrefix ?? "";
    const tiles = new Map<string, TilesetTile>();
    const build = (
      tile: TilesetTile,
      parentTransform: readonly number[],
    ): StreamNode => {
      const key = prefix + tile.id;
      tiles.set(key, tile);
      const transform = multiply(parentTransform, tile.transform);
      const cached = cache.get(tile);
      const count = options.count?.(tile) ?? 0;
      const bytes = options.bytes?.(tile) ?? 0;
      const pending = options.childrenPending?.(tile) ?? false;
      const children = pending
        ? null
        : tile.children.map((child) => build(child, transform));
      if (
        cached &&
        cached.count === count &&
        cached.bytes === bytes &&
        (cached.children === null
          ? children === null
          : children !== null &&
            cached.children.length === children.length &&
            cached.children.every((child, i) => child === children[i]))
      )
        return cached;
      const node: StreamNode = {
        key,
        ...placeTile(tile, model, transform, scaleMode),
        refine: "replace",
        hasContent: tile.contentUrl !== undefined,
        get count() {
          return options.count?.(tile) ?? 0;
        },
        get triangles() {
          return options.triangles?.(tile) ?? 0;
        },
        get costKnown() {
          return options.costKnown?.(tile) ?? true;
        },
        bytes,
        children,
      };
      cache.set(tile, node);
      return node;
    };
    const root = build(options.root, model);
    return { root, tileOf: (key) => tiles.get(key) };
  };
};

/**
 * Presents explicit, implicit and external tiles as one hierarchy. Explicit
 * branches use worker-placed volumes and open only when selection visits them.
 */

import { ecefToGeodetic } from "../../core/ellipsoid";
import type { Vec3 } from "../../core/geometry";
import { IDENTITY, invert, multiply, transformPoint } from "../../core/mat4";
import type { StreamNode } from "../../core/stream/selectionEngine";
import {
  createTileVolume,
  TILE_VOLUME_FLOATS,
  type TileVolume,
  volumeDistance,
} from "../../core/stream/tileVolume";
import { packedTileReference } from "../packedTileset";
import {
  encloseTilesetVolume,
  type GeometricErrorScale,
  type TilesetBoundingVolume,
  type TilesetTile,
} from "../tilesetSource";

export type TilesetTreeOptions = {
  readonly root: TilesetTile;
  /** Caller-owned anchor x tileset-to-scene transform. */
  readonly modelMatrix?: readonly number[];
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly bytes?: (tile: TilesetTile) => number;
  readonly count?: (tile: TilesetTile) => number;
  readonly triangles?: (tile: TilesetTile) => number;
  readonly costKnown?: (tile: TilesetTile) => boolean;
  readonly children?: (tile: TilesetTile) => readonly TilesetTile[] | null;
  readonly hasContent?: (tile: TilesetTile) => boolean;
  readonly keyPrefix?: string;
};

export type TilesetTree = {
  readonly root: StreamNode;
  tileOf(key: string): TilesetTile | undefined;
  eligible(node: StreamNode, position: Vec3): boolean;
};

const columnScale = (m: readonly number[], column: number): number =>
  Math.hypot(m[column * 4]!, m[column * 4 + 1]!, m[column * 4 + 2]!);

type PlacedTile = Pick<StreamNode, "volume" | "geometricError">;

export const placeTilesetVolume = (
  volume: TilesetBoundingVolume,
  model: readonly number[],
  transform: readonly number[],
): TileVolume =>
  createTileVolume(
    encloseTilesetVolume(volume),
    "region" in volume ? model : transform,
    "radius" in volume,
  );

const placeTile = (
  tile: TilesetTile,
  model: readonly number[],
  transform: readonly number[],
  scaleMode: GeometricErrorScale,
): PlacedTile => {
  const scale = Math.max(
    columnScale(transform, 0),
    columnScale(transform, 1),
    scaleMode === "horizontal" ? 0 : columnScale(transform, 2),
  );
  return {
    volume: placeTilesetVolume(tile.boundingVolume, model, transform),
    geometricError: tile.geometricError * scale,
  };
};

const PLACED_TILE_FLOATS = 2 + TILE_VOLUME_FLOATS;

export type PlacedTileset = Float64Array<ArrayBuffer>;

export const placeTileset = (
  root: TilesetTile,
  tileCount: number,
  model: readonly number[],
  scaleMode: GeometricErrorScale,
): PlacedTileset => {
  const packed = new Float64Array(tileCount * PLACED_TILE_FLOATS);
  let offset = 0;
  const pack = (tile: TilesetTile): void => {
    const placed = placeTile(
      tile,
      model,
      multiply(model, tile.worldTransform),
      scaleMode,
    );
    packed[offset] = placed.geometricError;
    packed[offset + 1] = Number(placed.volume.sphere);
    packed.set(placed.volume.data, offset + 2);
    offset += PLACED_TILE_FLOATS;
    for (const child of tile.children) pack(child);
  };
  pack(root);
  return packed;
};

const placedTileAt = (packed: PlacedTileset, index: number): PlacedTile => {
  const offset = index * PLACED_TILE_FLOATS;
  const data = packed.subarray(offset + 2, offset + PLACED_TILE_FLOATS);
  return {
    geometricError: packed[offset]!,
    volume: {
      data,
      sphere: packed[offset + 1] === 1,
      center: [data[0]!, data[1]!, data[2]!],
    },
  };
};

const requestVolumeTest = (
  volume: TilesetBoundingVolume,
  model: readonly number[],
  transform: readonly number[],
): ((point: Vec3) => boolean) => {
  if ("region" in volume) {
    const sceneToEcef = invert(model);
    if (!sceneToEcef) return () => false;
    const [west, south, east, north, low, high] = volume.region;
    return (point) => {
      const { longitude, latitude, height } = ecefToGeodetic(
        transformPoint(sceneToEcef, point),
      );
      const insideLongitude =
        west <= east
          ? longitude >= west && longitude <= east
          : longitude >= west || longitude <= east;
      return (
        insideLongitude &&
        latitude >= south &&
        latitude <= north &&
        height >= low &&
        height <= high
      );
    };
  }
  if ("radius" in volume) {
    const sceneToLocal = invert(transform);
    if (!sceneToLocal) return () => false;
    return (point) => {
      const [x, y, z] = transformPoint(sceneToLocal, point);
      const dx = x - volume.center[0];
      const dy = y - volume.center[1];
      const dz = z - volume.center[2];
      return dx * dx + dy * dy + dz * dz <= volume.radius * volume.radius;
    };
  }
  const placed = placeTilesetVolume(volume, model, transform);
  return (point) => volumeDistance(placed, point) === 0;
};

export const createTilesetTreeBuilder = () => {
  let cached = new WeakMap<TilesetTile, PlacedTile>();
  let placedBy: readonly number[] = IDENTITY;
  let placedScale: GeometricErrorScale = "maximum";
  return (options: TilesetTreeOptions): TilesetTree => {
    const model = options.modelMatrix ?? IDENTITY;
    const scaleMode = options.geometricErrorScale ?? "maximum";
    if (
      (placedBy !== model && model.some((value, i) => value !== placedBy[i])) ||
      scaleMode !== placedScale
    ) {
      cached = new WeakMap();
      placedBy = Array.from(model);
      placedScale = scaleMode;
    }
    const prefix = options.keyPrefix ?? "";
    const tiles = new Map<string, TilesetTile>();
    const volumeTests = new Map<string, (point: Vec3) => boolean>();
    const build = (tile: TilesetTile): StreamNode => {
      const key = prefix + tile.id;
      tiles.set(key, tile);
      const reference = packedTileReference(tile);
      const packed = reference?.packet.placed;
      const transform = () => multiply(model, tile.worldTransform);
      let placed = cached.get(tile);
      if (!placed) {
        placed =
          reference && packed
            ? placedTileAt(packed, reference.index)
            : placeTile(tile, model, transform(), scaleMode);
        cached.set(tile, placed);
      }
      const viewerVolume = tile.viewerRequestVolume;
      if (viewerVolume)
        volumeTests.set(
          key,
          requestVolumeTest(viewerVolume, model, transform()),
        );
      let children: readonly StreamNode[] | null | undefined;
      return {
        key,
        ...placed,
        refine: tile.refine,
        get hasContent() {
          return options.hasContent?.(tile) ?? tile.contents.length !== 0;
        },
        get count() {
          return options.count?.(tile) ?? 0;
        },
        get triangles() {
          return options.triangles?.(tile) ?? 0;
        },
        get costKnown() {
          return options.costKnown?.(tile) ?? true;
        },
        get bytes() {
          return options.bytes?.(tile) ?? 0;
        },
        get children() {
          if (children !== undefined) return children;
          const authored = options.children
            ? options.children(tile)
            : tile.children;
          return (children = authored === null ? null : authored.map(build));
        },
      };
    };
    return {
      root: build(options.root),
      tileOf: (key) => tiles.get(key),
      eligible: (node, position) =>
        volumeTests.get(node.key)?.(position) ?? true,
    };
  };
};

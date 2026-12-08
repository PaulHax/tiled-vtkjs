import type { Vec3 } from "./geometry";

/** Read-only decoded payload of one octree node, potentially shared across views. */
export type PointTileData = {
  /** World-space origin the tile-local positions are relative to. */
  readonly origin: Vec3;
  /**
   * Tile-local xyz triplets, `3 * pointCount` floats, in progressive order:
   * every prefix has to be a spatially representative sample of the node,
   * because that is exactly what progressive drawing puts on the screen. LAS
   * and COPC record order promises no such thing, so a source that does not
   * already have one applies {@link orderTileForProgressiveDrawing} to the
   * payload it decoded — see {@link TileSource.loadTile}.
   */
  readonly positions: Float32Array;
  /** Optional per-point color, `3 * pointCount` bytes (RGB). */
  readonly rgb?: Uint8Array;
  readonly pointCount: number;
  /** Authored position indices for features queried on submitted points. */
  readonly sourcePointIndices?: Uint32Array;
};

/**
 * Decoded bytes a tile occupies, plus a per-tile object estimate. Lives here
 * so the controller's `decodedBytes` and the adapter's `gpuResidentBytes`
 * cannot disagree about what a tile costs — their docs promise they agree.
 */
const tileOverhead = 64;
export const maxDecodedPointBytes = 15;
export const pointTileByteLimit = (points: number) =>
  maxDecodedPointBytes * points + tileOverhead;

export const tileBytes = (tile: PointTileData): number =>
  tile.positions.byteLength +
  (tile.rgb?.byteLength ?? 0) +
  (tile.sourcePointIndices?.byteLength ?? 0) +
  tileOverhead;

export const DEFAULT_POINT_DIAMETER_CSS_PX = 2;

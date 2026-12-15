/**
 * Tile-source contract.
 *
 * Two reference implementations ship with the library: `createHttpTileSource`
 * (a revision-scoped hierarchy/tile HTTP protocol with PCT1 binary tiles) and
 * `createCopcTileSource` (direct COPC reads, e.g. over HTTP Range requests).
 * Anything exposing the same octree shape can implement it.
 */

import type { VoxelKey } from "./octree";
import type { Bounds } from "../core/geometry";
import type { PointTileData as TileData } from "../core/pointTileData";
export type { PointTileData as TileData } from "../core/pointTileData";
export {
  maxDecodedPointBytes,
  pointTileByteLimit,
  tileBytes,
} from "../core/pointTileData";
import type { MemoryWork } from "../core/memoryResources";

export type TileSourceMetadata = {
  /** Total points in the dataset. */
  readonly pointCount: number;
  /**
   * The data's own extent, when the source knows it.
   *
   * Deliberately not the octree's root cube: that cube encloses the data, so
   * for a survey far wider than it is tall its centre sits high in empty air.
   * A host framing the scene from it orbits about a point in the sky. A source
   * that cannot state the real extent omits this, and a host then has nothing
   * to frame from but the root node's bounds.
   */
  readonly bounds?: Bounds;
};

/** One hierarchy entry, as delivered by a hierarchy page. */
export type NodeInfo = {
  readonly key: VoxelKey;
  /** Points stored in this node (0 is legal: structural node). */
  readonly pointCount: number;
  /** Conservative render-space AABB, before any actor registration transform. */
  readonly bounds: Bounds;
  /** Effective metric point spacing for this node, in render-space units. */
  readonly spacing: number;
  /**
   * Children known to exist. When absent, consumers derive children from the
   * presence of sibling entries in the same (or previously loaded) pages.
   */
  readonly children?: readonly VoxelKey[];
  /**
   * True when this entry only points at a further hierarchy page rooted at
   * `key`: call `nodes(key)` to materialize the subtree before using it.
   */
  readonly pageRef?: boolean;
};

export type LoadOptions = {
  /**
   * Abort in-flight I/O and decoding; the promise rejects on abort. Hierarchy
   * requests are scheduled and cancelled exactly like tile requests, so both
   * take the same options.
   */
  readonly signal?: AbortSignal;
  /** Shared operation ownership, retained until physical completion. */
  readonly memory?: MemoryWork;
};

/** A byte read whose result can be sent to a decoder in a separate stage. */
export type StagedTileRead = {
  readonly url?: string;
  read(
    signal?: AbortSignal,
  ): Promise<(signal?: AbortSignal) => Promise<TileData>>;
};

/** Fetch child metadata without reserving a decoder. */
export type StagedNodesRead = {
  readonly url?: string;
  read(abortSignal?: AbortSignal): Promise<NodeInfo[]>;
};

/** A source of octree point-cloud tiles. */
export type TileSource = {
  canRead?(kind: "hierarchy" | "tile", key: VoxelKey): boolean;
  stagedTile?(key: VoxelKey): StagedTileRead | undefined;
  stagedNodes?(lookupKey: VoxelKey): StagedNodesRead | undefined;

  /** Dataset metadata, resolved when the source was created. */
  metadata(): TileSourceMetadata;
  /**
   * Hierarchy entries for the page rooted at `key` (the root page for the
   * root key). May return entries for several levels at once.
   */
  nodes(key: VoxelKey, opts?: LoadOptions): Promise<NodeInfo[]>;
  /**
   * Fetch and decode one node's points, in the progressive order
   * {@link TileData.positions} describes. Ordering belongs to the source
   * because that is where the payload is already handled. A worker-backed
   * source orders the payload off the main thread and before transfer.
   */
  loadTile(key: VoxelKey, opts?: LoadOptions): Promise<TileData>;
  /** Release source-owned resources such as a decoding worker. The host owns this lifetime. */
  dispose?(): void;
};

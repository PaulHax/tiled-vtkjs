import type { LoadStage } from "../core/stream/loadStages";
import type { ResourcePipeline } from "../core/stream/resourcePipeline";
import { createTileData, type TileDemand } from "../core/stream/tileData";
import {
  keyAtZoom,
  parseTileKey,
  tileKey,
  tileParent,
  type TileId,
} from "../core/webMercator";

export type OverlayTiles = {
  readonly minZoom?: number;
  readonly maxZoom: number;
  /** Ancestors count toward the limit. */
  readonly maximumTiles: number;
  covers(mapTile: TileId): boolean;
};

export type OverlayContext = Readonly<{
  resources: ResourcePipeline;
  member?: string;
  onError: (cause: unknown) => void;
  change: () => void;
}>;

export type OverlayRegion = {
  readonly tile: TileId;
  readonly request: boolean;
};

export type OverlayStore<T> = {
  get(lookupKey: string): T | undefined;
  /** Read without painting. */
  peek?(key: string): T | undefined;
  use(lookupKey: string): void;
  state(lookupKey: string): "ready" | "failed" | "loading" | "unloaded";
  update(demand: ReadonlyMap<string, TileDemand>): void;
  values(): Iterable<T>;
  readonly pending: number;
  dispose(): void;
};

export type OverlayLayer<T> = {
  readonly tiles: OverlayTiles;
  open(ctx: OverlayContext): OverlayStore<T>;
};

export const requestedTiles =
  <T>(
    stage: (key: string, mapTile: TileId) => LoadStage<T>,
    byteLength: (item: T) => number,
  ) =>
  (ctx: OverlayContext): OverlayStore<T> =>
    createTileData({
      resources: ctx.resources,
      member: ctx.member,
      onError: ctx.onError,
      change: ctx.change,
      byteLength,
      stage: (cacheKey) => stage(cacheKey, parseTileKey(cacheKey)),
    });

type OverlayTree<T extends { readonly tile: TileId }> = {
  /**
   * Let coarse ground retire when imagery finishes or cannot cover the tile.
   */
  settled(mapTile: TileId): boolean;
  /** Pin overviews and last frame's images. */
  retain(visible: readonly T[]): void;
  /**
   * Fill gaps from coarser levels. During zoom-out, suspend the cap and
   * include resident overviews.
   */
  update(areas: readonly OverlayRegion[], widening: boolean): readonly T[];
  /** Delay the switch until the new layer draws something. */
  replace(mapLayer: OverlayLayer<T>): void;
  clear(): void;
  readonly pending: number;
  dispose(): void;
};

/** Pin all tiles through this level. */
export const OVERVIEW_ZOOM = 2;

// Order ties spatially so network timing cannot change the cut.
const budgetedCoverage = (
  regions: readonly OverlayRegion[],
  minimumZoom: number,
  limit: number,
) => {
  const coverage = new Map<string, TileId>();
  for (const { tile, request } of regions) {
    if (!request) continue;
    for (
      let level: TileId | undefined = tile;
      level && level.z >= minimumZoom;
      level = tileParent(level)
    ) {
      const key = tileKey(level);
      if (coverage.has(key)) break;
      coverage.set(key, level);
    }
  }
  if (coverage.size <= limit) return undefined;
  return new Map(
    [...coverage]
      .sort(([, a], [, b]) => a.z - b.z || a.y - b.y || a.x - b.x)
      .slice(0, limit),
  );
};

export const createOverlayPyramid = <T extends { readonly tile: TileId }>(
  ctx: OverlayContext,
  initial: OverlayLayer<T>,
): OverlayTree<T> => {
  let tiles = initial.tiles;
  let current = initial.open(ctx);
  let previousLayer: readonly T[] = [];
  let lastDrawn = new Set<T>();
  // Ancestor lookup must never trigger a repaint.
  const residentAncestor = (key: string) => {
    if (!current.peek) return current.get(key);
    const value = current.peek(key);
    return value && lastDrawn.has(value) ? value : undefined;
  };

  return {
    settled(mapTile) {
      const overlayLayer = keyAtZoom(mapTile, tiles.maxZoom);
      if (!tiles.covers(mapTile) || overlayLayer.z < (tiles.minZoom ?? 0))
        return true;
      const state = current.state(tileKey(overlayLayer));
      return state === "ready" || state === "failed";
    },
    retain(visible) {
      lastDrawn = new Set(visible);
      for (const inputValue of current.values())
        if (inputValue.tile.z <= OVERVIEW_ZOOM)
          current.use(tileKey(inputValue.tile));
      for (const { tile: mapTile } of visible) current.use(tileKey(mapTile));
    },
    update(patches, widening) {
      const minimumZoom = tiles.minZoom ?? 0;
      const areas = patches
        .filter(({ tile: mapTile }) => tiles.covers(mapTile))
        .map(({ tile: mapTile, request: pendingRequest }) => ({
          tile: keyAtZoom(mapTile, tiles.maxZoom),
          request: pendingRequest,
        }));
      const allowedTiles = widening
        ? undefined
        : budgetedCoverage(areas, minimumZoom, tiles.maximumTiles);
      const demand = new Map<string, TileDemand>();
      const requestTile = (tile: TileId) => {
        const cacheKey = tileKey(tile);
        const state = current.state(cacheKey);
        if (state !== "ready" && state !== "failed")
          demand.set(cacheKey, { depth: tile.z, priority: 1 / (2 + tile.z) });
      };
      const visibleImages = new Map<string, T>();
      for (const region of areas) {
        let mapTile: TileId | undefined = region.tile;
        while (
          allowedTiles &&
          region.request &&
          mapTile &&
          mapTile.z >= minimumZoom &&
          !allowedTiles.has(tileKey(mapTile))
        )
          mapTile = tileParent(mapTile);
        if (!mapTile || mapTile.z < minimumZoom) continue;
        if (region.request) requestTile(mapTile);
        // Don't discard loaded detail for a pending ancestor.
        const begin =
          current.state(tileKey(mapTile)) === "ready" ? mapTile : region.tile;
        let covered = false;
        let fallbackTile = mapTile;
        for (
          let level: TileId | undefined = begin;
          level && level.z >= minimumZoom;
          level = tileParent(level)
        ) {
          const cacheKey = tileKey(level);
          const value = covered
            ? residentAncestor(cacheKey)
            : current.get(cacheKey);
          if (value) {
            visibleImages.set(cacheKey, value);
            current.use(cacheKey);
            covered = true;
          }
          if (region.request && level.z <= OVERVIEW_ZOOM) requestTile(level);
          if (current.state(cacheKey) !== "failed") fallbackTile = level;
        }
        // Neighbors can fill gaps from one ancestor.
        if (!covered && region.request) requestTile(fallbackTile);
      }
      current.update(demand);
      if (widening) {
        for (const inputValue of current.values()) {
          if (inputValue.tile.z > OVERVIEW_ZOOM) continue;
          const key = tileKey(inputValue.tile);
          current.use(key);
          visibleImages.set(key, inputValue);
        }
      }
      if (!visibleImages.size) return previousLayer;
      previousLayer = [];
      return [...visibleImages.values()];
    },
    replace(nextValue) {
      const loaded = [...current.values()];
      if (loaded.length) previousLayer = loaded;
      current.dispose();
      tiles = nextValue.tiles;
      current = nextValue.open(ctx);
    },
    clear() {
      current.update(new Map());
    },
    get pending() {
      return current.pending;
    },
    dispose() {
      current.dispose();
    },
  };
};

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
  readonly preview?: boolean;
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
  readonly weight?: number;
  readonly blocked?: boolean;
  /** Newly visible during an incomplete traversal. */
  readonly exposed?: boolean;
};

// Replaying a requested patch as a cache-only patch too would bypass the
// imagery budget. Only newly exposed patches need a separate cache lookup.
export const partialRegions = (
  draped: readonly (OverlayRegion & { readonly patch: TileId })[],
  targets: ReadonlyMap<string, OverlayRegion> | undefined,
  maxZoom: number,
): readonly OverlayRegion[] => {
  if (!targets?.size) return draped;
  const regions = [...targets.values()];
  const coverage = new Set<string>();
  let minimum = maxZoom;
  for (const { tile, request } of regions) {
    if (!request) continue;
    const image = keyAtZoom(tile, maxZoom);
    coverage.add(tileKey(image));
    minimum = Math.min(minimum, image.z);
  }
  // A split or a different falloff can give a patch a new geometry key
  // without exposing any new imagery.
  for (const region of draped) {
    if (targets.has(tileKey(region.patch))) continue;
    let patch = keyAtZoom(region.patch, maxZoom);
    while (patch.z > minimum && !coverage.has(tileKey(patch)))
      patch = tileParent(patch)!;
    if (!coverage.has(tileKey(patch)))
      regions.push({ ...region, exposed: true });
  }
  return regions;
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
   * Fill gaps from coarser levels. During zoom-out, request blocked replacements and
   * include resident overviews.
   */
  update(
    areas: readonly OverlayRegion[],
    widening: boolean,
    pullback?: TileId,
    compact?: () => readonly OverlayRegion[],
    zooming?: boolean,
  ): readonly T[];
  /** Delay the switch until the new layer draws something. */
  replace(mapLayer: OverlayLayer<T>): void;
  clear(): void;
  readonly pending: number;
  dispose(): void;
};

/** Pin all tiles through this level. */
export const OVERVIEW_ZOOM = 2;
// A regional ancestor covers a large zoom reversal without enlarging the
// globally pinned overview set. Give it lower priority than visible detail.
export const REGIONAL_ZOOM = 8;

const coverageOf = (regions: readonly OverlayRegion[], minimumZoom: number) => {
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
  return coverage;
};

// Preserve complete coarse levels. Spend a partial level near the camera
// focus, breaking ties spatially so load order cannot change the cut.
const budgetedCoverage = (
  regions: readonly OverlayRegion[],
  minimumZoom: number,
  limit: number,
  coverage: Map<string, TileId>,
) => {
  const weights = new Map<string, number>();
  for (const { tile, request, weight = 0 } of regions) {
    if (!request || weight === 0) continue;
    for (
      let level: TileId | undefined = tile;
      level && level.z >= minimumZoom;
      level = tileParent(level)
    ) {
      const key = tileKey(level);
      if ((weights.get(key) ?? 0) >= weight) break;
      weights.set(key, weight);
    }
  }
  return new Map(
    [...coverage]
      .sort(
        ([left, a], [right, b]) =>
          a.z - b.z ||
          (weights.get(right) ?? 0) - (weights.get(left) ?? 0) ||
          a.y - b.y ||
          a.x - b.x,
      )
      .slice(0, limit),
  );
};

export const createOverlayPyramid = <T extends { readonly tile: TileId }>(
  ctx: OverlayContext,
  initial: OverlayLayer<T>,
): OverlayTree<T> => {
  let tiles = initial.tiles;
  let current = initial.open(ctx);
  let selection: readonly T[] = [];
  let switching = false;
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
    update(patches, widening, pullback, compact, zooming) {
      const minimumZoom = tiles.minZoom ?? 0;
      const coveredAreas = (regions: readonly OverlayRegion[]) =>
        regions
          .filter(({ tile: mapTile }) => tiles.covers(mapTile))
          .map((region) => ({
            ...region,
            tile: keyAtZoom(region.tile, tiles.maxZoom),
          }));
      let areas = coveredAreas(patches);
      let coverage = coverageOf(areas, minimumZoom);
      const overBudget = coverage.size > tiles.maximumTiles;
      // A held patch needs its exact replacement to retire. Request it
      // separately so a single hold cannot raise detail across the view.
      const replacements =
        widening && overBudget
          ? areas.filter(({ request, blocked }) => request && blocked)
          : [];
      if (overBudget && compact) {
        areas = coveredAreas(compact());
        coverage = coverageOf(areas, minimumZoom);
      }
      const allowedTiles =
        coverage.size > tiles.maximumTiles
          ? budgetedCoverage(areas, minimumZoom, tiles.maximumTiles, coverage)
          : undefined;
      const demand = new Map<string, TileDemand>();
      const requestTile = (tile: TileId, priority = 1 / (2 + tile.z)) => {
        const cacheKey = tileKey(tile);
        const state = current.state(cacheKey);
        if (
          state !== "ready" &&
          state !== "failed" &&
          priority > (demand.get(cacheKey)?.priority ?? -1)
        )
          demand.set(cacheKey, { depth: tile.z, priority });
      };
      const previews = new Map<
        string,
        { tile: TileId; leaves: Set<string>; priority: number }
      >();
      const overviewPriority = 1 / (2 + OVERVIEW_ZOOM);
      for (const { tile, weight } of replacements)
        requestTile(tile, (overviewPriority * (2 + (weight ?? 0))) / 4);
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

        // Don't discard loaded detail for a pending ancestor.
        const begin =
          current.state(tileKey(mapTile)) === "ready" ? mapTile : region.tile;
        let covered = false;
        let bestZoom = minimumZoom - 1;
        let fallbackTile = mapTile;
        for (
          let level: TileId | undefined = begin;
          level && level.z >= minimumZoom;
          level = tileParent(level)
        ) {
          const cacheKey = tileKey(level);
          // A merged patch or newly exposed sibling may walk up to an
          // image excluded by the current cut. Leave shared levels to
          // the requested branch, including its pending-ancestor fallback.
          if (
            allowedTiles &&
            region.exposed &&
            coverage.has(cacheKey) &&
            !allowedTiles.has(cacheKey)
          )
            continue;
          const value = covered
            ? residentAncestor(cacheKey)
            : current.get(cacheKey);
          if (value) {
            visibleImages.set(cacheKey, value);
            current.use(cacheKey);
            if (!covered) bestZoom = level.z;
            covered = true;
          }
          if (region.request && level.z <= OVERVIEW_ZOOM) requestTile(level);
          if (
            region.request &&
            tiles.preview &&
            level.z === REGIONAL_ZOOM &&
            mapTile.z >= REGIONAL_ZOOM + 4
          )
            requestTile(level, overviewPriority / 8);
          if (current.state(cacheKey) !== "failed") fallbackTile = level;
        }
        if (region.request) {
          // Keep world overviews ahead of local detail. Within the local
          // queue, fill holes, unblock replacements, then refine visible tiles.
          const band = !covered ? 2 : region.blocked ? 1 : 0;
          const priority =
            (overviewPriority * (1 + band + (region.weight ?? 0))) / 4;
          // A two-level preview covers up to sixteen local images. Skip
          // it when cached imagery is already within one level of it.
          if (
            tiles.preview &&
            mapTile.z - Math.max(bestZoom, OVERVIEW_ZOOM) >= 4
          ) {
            const tile = keyAtZoom(mapTile, mapTile.z - 2);
            const key = tileKey(tile);
            let group = previews.get(key);
            if (!group) {
              group = { tile, leaves: new Set(), priority: 0 };
              previews.set(key, group);
            }
            group.leaves.add(tileKey(mapTile));
            group.priority = Math.max(group.priority, priority);
          }
          const parent =
            zooming &&
            tiles.preview &&
            mapTile.z > minimumZoom &&
            !region.blocked &&
            current.state(tileKey(mapTile)) === "unloaded"
              ? tileParent(mapTile)
              : undefined;
          requestTile(parent ?? mapTile, priority);
        }
        // Neighbors can fill gaps from one ancestor.
        if (!covered && region.request) requestTile(fallbackTile);
      }
      // Require at least half a block of distinct tiles before spending
      // a request. A parent already queued for the view can do the same job.
      for (const [key, { tile, leaves, priority }] of previews) {
        const parent = tileParent(tile);
        if (demand.has(key) || (parent && demand.has(tileKey(parent))))
          continue;
        if (leaves.size >= 8 || current.state(key) === "loading")
          requestTile(tile, priority);
      }
      // Speculative requests never enter the draw list. Skip them under
      // pressure and keep the parent ring below visible refinements.
      if (pullback && !allowedTiles && tiles.preview && areas.length) {
        for (
          let z = pullback.z;
          z >= Math.max(minimumZoom, OVERVIEW_ZOOM + 1, pullback.z - 1);
          z--
        ) {
          const { x, y } = keyAtZoom(pullback, z);
          const size = 2 ** z;
          // At the source ceiling the next pullback can expose the entire
          // parent ring. Below it only forecast parents of the child block.
          const narrow = z < pullback.z && pullback.z < tiles.maxZoom;
          const dx0 = narrow ? (pullback.x % 2) - 1 : -1;
          const dy0 = narrow ? (pullback.y % 2) - 1 : -1;
          const span = narrow ? 2 : 3;
          for (let dx = dx0; dx < dx0 + span; dx++)
            for (let dy = dy0; dy < dy0 + span; dy++) {
              const tile = { z, x: (x + dx + size) % size, y: y + dy };
              if (tile.y >= 0 && tile.y < size && tiles.covers(tile))
                requestTile(
                  tile,
                  z === pullback.z
                    ? overviewPriority / 2
                    : overviewPriority / 8,
                );
            }
        }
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
      if (switching && !visibleImages.size) return selection;
      switching = false;
      selection = [...visibleImages.values()];
      return selection;
    },
    replace(nextValue) {
      // Keep only the displayed images while the replacement loads. Other
      // cached tiles lose their memory accounting when the old store closes.
      switching = true;
      lastDrawn.clear();
      current.dispose();
      tiles = nextValue.tiles;
      current = nextValue.open(ctx);
    },
    clear() {
      selection = [];
      lastDrawn.clear();
      current.update(new Map());
    },
    get pending() {
      return current.pending;
    },
    dispose() {
      selection = [];
      lastDrawn.clear();
      current.dispose();
    },
  };
};

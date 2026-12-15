import { createTileData, type TileDemand } from "../core/stream/tileData";
import { parseTileKey, tileKey, type TileId } from "../core/webMercator";
import type { GeneratedImagerySource, PaintedImageryTile } from "./imagery";
import { type OverlayContext, type OverlayStore } from "./overlayPyramid";

/**
 * Cache each size separately over shared data. While resizing, reuse the last
 * image until its data arrives. Unmeasured tiles default to nominalWidth width.
 */
export const createDerivedOverlay = <Data>(
  inputSource: GeneratedImagerySource<Data>,
  ctx: OverlayContext,
  release: (payload: Data) => void,
  shown: (mapTile: TileId) => number,
  currentWidth: (tile: TileId) => number | undefined = () => undefined,
): OverlayStore<PaintedImageryTile> => {
  const measuredWidth = (tile: TileId) => {
    if (!inputSource.paintedShown) return shown(tile);
    const now = currentWidth(tile);
    return now === undefined ? undefined : inputSource.paintedShown(tile, now);
  };
  const nominalWidth = (tile: TileId) => {
    const width = shown(tile);
    return inputSource.paintedShown?.(tile, width) ?? width;
  };
  const bitmaps = new Map<
    Data,
    Map<string, { readonly size: number; readonly image: PaintedImageryTile }>
  >();
  const dataKey = (key: string, mapTile: TileId, size: number | undefined) =>
    (size === undefined ? displayedSources.get(key) : undefined) ??
    tileKey(inputSource.dataTile(mapTile, size ?? nominalWidth(mapTile)));
  const sourceKey = (key: string) => {
    const mapTile = parseTileKey(key);
    return dataKey(key, mapTile, measuredWidth(mapTile));
  };
  const displayedSources = new Map<string, string>();
  const visitedTiles = new Set<string>();
  const previousImage = (key: string) => {
    const previousKey = displayedSources.get(key);
    const value =
      previousKey === undefined ? undefined : payload.get(previousKey);
    return value === undefined
      ? undefined
      : bitmaps.get(value)?.get(key)?.image;
  };
  const payload = createTileData<Data>({
    resources: ctx.resources,
    member: ctx.member,
    onError: ctx.onError,
    change: ctx.change,
    byteLength: (item) => inputSource.byteLength(item),
    stage: (key) => inputSource.request(parseTileKey(key)),
    onEvict(inputValue) {
      bitmaps.delete(inputValue);
      release(inputValue);
    },
  });

  return {
    get(lookupKey) {
      visitedTiles.add(lookupKey);
      const mapTile = parseTileKey(lookupKey);
      const size = measuredWidth(mapTile);
      const desired = dataKey(lookupKey, mapTile, size);
      const inputValue = payload.get(desired);
      if (inputValue === undefined) return previousImage(lookupKey);
      displayedSources.set(lookupKey, desired);
      let tileSet = bitmaps.get(inputValue);
      if (!tileSet) bitmaps.set(inputValue, (tileSet = new Map()));
      let entry = tileSet.get(lookupKey);
      if (!entry || (size !== undefined && entry.size !== size)) {
        const paintSize = size ?? nominalWidth(mapTile);
        entry = {
          size: paintSize,
          image: inputSource.image(mapTile, inputValue, paintSize),
        };
        tileSet.set(lookupKey, entry);
      }
      return entry.image;
    },
    peek(key) {
      visitedTiles.add(key);
      const value = payload.get(sourceKey(key));
      return value === undefined
        ? previousImage(key)
        : bitmaps.get(value)?.get(key)?.image;
    },
    use(lookupKey) {
      const wanted = sourceKey(lookupKey);
      payload.use(wanted);
      const previousKey = displayedSources.get(lookupKey);
      if (
        previousKey !== undefined &&
        previousKey !== wanted &&
        payload.get(wanted) === undefined
      )
        payload.use(previousKey);
    },
    state: (key) => payload.state(sourceKey(key)),
    update(wants) {
      for (const key of displayedSources.keys())
        if (!visitedTiles.has(key)) displayedSources.delete(key);
      visitedTiles.clear();
      const requiredTiles = new Map<string, TileDemand>();
      for (const [lookupKey, want] of wants) {
        const wanted = sourceKey(lookupKey);
        const known = requiredTiles.get(wanted);
        requiredTiles.set(
          wanted,
          known
            ? {
                depth: Math.min(known.depth, want.depth),
                priority: Math.max(known.priority, want.priority),
              }
            : want,
        );
      }
      payload.update(requiredTiles);
    },
    *values() {
      for (const inputValue of payload.values()) {
        const tileSet = bitmaps.get(inputValue);
        if (tileSet)
          for (const { image: bitmap } of tileSet.values()) yield bitmap;
      }
    },
    get pending() {
      return payload.pending;
    },
    dispose() {
      for (const inputValue of payload.values()) release(inputValue);
      bitmaps.clear();
      displayedSources.clear();
      visitedTiles.clear();
      payload.dispose();
    },
  };
};

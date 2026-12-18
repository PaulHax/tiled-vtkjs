import {
  createPointPageLayer,
  type PointPageDraw,
  type PointPageTile,
} from "./pointPageLayer";
import { fallbackBudgets } from "../core/deviceBudgets";
import type { SceneHost } from "./sceneHost";
import { shareLayerPerHost, type HostLayerSources } from "./sharedHostLayer";

type DrawSet = {
  readonly load: readonly PointPageTile[];
  readonly draw: readonly PointPageDraw[];
};

type Source = {
  readonly drawSet: () => DrawSet;
  readonly maximumPoints?: () => number;
  readonly onReady: () => void;
  readonly onError?: (error: unknown, tile: PointPageTile) => void;
};

const makePointLayer = (
  viewHost: SceneHost,
  {
    sources: sourceList,
    owners: resourceOwners,
  }: HostLayerSources<PointPageTile, Source>,
) => {
  const drawSets = new Map<Source, DrawSet>();
  let previousBudget: number | undefined;
  let needsUpdate = true;
  const pages = createPointPageLayer({
    renderer: viewHost.renderer,
    device: viewHost.webGpuDevice,
    resources: viewHost.resources,
    onReady: (tile) => resourceOwners.get(tile)?.onReady(),
    onError: (error, tile) => resourceOwners.get(tile)?.onError?.(error, tile),
  });
  const layer = {
    ...pages,
    prepare() {
      let pointLimit: number | undefined;
      for (const source of sourceList) {
        pointLimit ??= source.maximumPoints?.();
        const drawSet = source.drawSet();
        if (drawSets.get(source) !== drawSet) {
          drawSets.set(source, drawSet);
          needsUpdate = true;
        }
      }
      const pointBudget =
        pointLimit ??
        viewHost.budgets()?.budgets.points ??
        fallbackBudgets.points;
      if (!needsUpdate && previousBudget === pointBudget) {
        pages.prepare();
        return;
      }
      needsUpdate = false;
      previousBudget = pointBudget;
      const load: PointPageTile[] = [];
      const orderedDraws: PointPageDraw[] = [];
      for (const [source, drawSet] of drawSets) {
        for (const tile of drawSet.load) {
          resourceOwners.set(tile, source);
          load.push(tile);
        }
        for (const entry of drawSet.draw) {
          resourceOwners.set(entry.tile, source);
          orderedDraws.push(entry);
        }
      }
      // Share the budget across sources, starting with coarse tiles.
      // The last tile can draw a prefix of its progressive point order.
      orderedDraws.sort((a, b) => a.tile.depth - b.tile.depth);
      let remaining = Math.floor(pointBudget);
      const draw: PointPageDraw[] = [];
      for (const entry of orderedDraws) {
        const count = Math.min(entry.count, remaining);
        if (count <= 0) break;
        draw.push({ ...entry, count });
        remaining -= count;
      }
      pages.setTiles(load, draw);
      pages.prepare();
    },
  };
  return {
    layer,
    pages,
    residentBytesFor: (belongs: (mapTile: PointPageTile) => boolean) =>
      sourceList.size === 1
        ? pages.residentBytes()
        : pages.residentBytesFor(belongs),
    left(inputSource: Source) {
      drawSets.delete(inputSource);
      needsUpdate = true;
      viewHost.resources.invalidate();
    },
  };
};

const attachPointLayer = shareLayerPerHost(makePointLayer);

export const registerPointSource = (host: SceneHost, source: Source) => {
  const { shared, belongs, leave } = attachPointLayer(host, source);
  const { pages: pageList } = shared;
  return {
    refreshOrigins: () => pageList.refreshOrigins(belongs),
    ready: pageList.ready,
    retain: pageList.retain,
    presented: () =>
      pageList.presented().filter(({ tile: mapTile }) => belongs(mapTile)),
    residentBytes: () => shared.residentBytesFor(belongs),
    release() {
      leave();
    },
  };
};

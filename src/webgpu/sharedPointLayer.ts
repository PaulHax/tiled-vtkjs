import {
  createPointPageLayer,
  type PointPageDraw,
  type PointPageTile,
} from "./pointPageLayer";
import type { SceneHost } from "./sceneHost";

export const DEFAULT_POINT_BUDGET = 8_000_000;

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

const createSharedPointLayer = (host: SceneHost) => {
  const sources = new Set<Source>();
  const published = new Map<Source, DrawSet>();
  let lastBudget: number | undefined;
  let dirty = true;
  const owners = new WeakMap<PointPageTile, Source>();
  const pages = createPointPageLayer({
    renderer: host.renderer,
    device: host.webGpuDevice,
    resources: host.resources,
    onReady: (tile) => owners.get(tile)?.onReady(),
    onError: (error, tile) => owners.get(tile)?.onError?.(error, tile),
  });
  const layer = {
    ...pages,
    prepare() {
      let configuredPoints: number | undefined;
      for (const source of sources) {
        configuredPoints ??= source.maximumPoints?.();
        const drawSet = source.drawSet();
        if (published.get(source) !== drawSet) {
          published.set(source, drawSet);
          dirty = true;
        }
      }
      const pointBudget =
        configuredPoints ??
        host.budgets()?.budgets.points ??
        DEFAULT_POINT_BUDGET;
      if (!dirty && lastBudget === pointBudget) {
        pages.prepare();
        return;
      }
      dirty = false;
      lastBudget = pointBudget;
      const load: PointPageTile[] = [];
      const candidates: PointPageDraw[] = [];
      for (const [source, drawSet] of published) {
        for (const tile of drawSet.load) {
          owners.set(tile, source);
          load.push(tile);
        }
        for (const entry of drawSet.draw) {
          owners.set(entry.tile, source);
          candidates.push(entry);
        }
      }
      // Keep a coarse-to-fine prefix across COPC and 3D Tiles; the last page
      // may contribute only part of its deterministic progressive order.
      candidates.sort((a, b) => a.tile.depth - b.tile.depth);
      let remaining = pointBudget;
      const draw: PointPageDraw[] = [];
      for (const entry of candidates) {
        const count = Math.min(entry.count, Math.floor(remaining));
        if (count <= 0) break;
        draw.push({ ...entry, count });
        remaining -= count;
      }
      pages.setTiles(load, draw);
      pages.prepare();
    },
  };
  host.addLayer(layer);
  return {
    register(source: Source) {
      sources.add(source);
      const belongs = (tile: PointPageTile) => owners.get(tile) === source;
      return {
        ready: pages.ready,
        retain: pages.retain,
        presented: () => pages.presented().filter(({ tile }) => belongs(tile)),
        residentBytes: () =>
          sources.size === 1
            ? pages.residentBytes()
            : pages.residentBytesFor(belongs),
        release() {
          if (!sources.delete(source)) return;
          published.delete(source);
          dirty = true;
          if (sources.size) host.resources.invalidate();
          else {
            shared.delete(host);
            host.removeLayer(layer);
          }
        },
      };
    },
  };
};

const shared = new WeakMap<
  SceneHost,
  ReturnType<typeof createSharedPointLayer>
>();

export const registerPointSource = (host: SceneHost, source: Source) => {
  let layer = shared.get(host);
  if (!layer) {
    layer = createSharedPointLayer(host);
    shared.set(host, layer);
  }
  return layer.register(source);
};

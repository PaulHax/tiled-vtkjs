import type { SceneCamera } from "../../core/sceneCamera";
import type { SceneHost } from "../../webgpu/sceneHost";
import type { SplatTilePages } from "../splatPageData";
import { createSplatPageLayer, type SplatQuality } from "./splatPageLayer";

type Source = {
  readonly id: string;
  load: readonly SplatTilePages[];
  show: readonly SplatTilePages[];
  readonly onReady: () => void;
  readonly onError: (error: unknown) => void;
};

const createSharedSplatLayer = (host: SceneHost, quality?: SplatQuality) => {
  const sources = new Set<Source>();
  const owners = new WeakMap<SplatTilePages, Source>();
  const layer = createSplatPageLayer({
    renderer: host.renderer,
    device: host.webGpuDevice,
    resources: host.resources,
    quality,
    maximumSplats: () => host.budgets()?.budgets.splats ?? 2_000_000,
    member: (tile) => owners.get(tile)?.id,
    onReady: (tile) => owners.get(tile)?.onReady(),
    sameSource: (a, b) => owners.get(a) === owners.get(b),
    onError(error) {
      for (const source of sources) source.onError(error);
    },
  });
  host.addLayer(layer);
  const publish = () =>
    layer.setTiles(
      [...sources].flatMap(({ load }) => load),
      [...sources].flatMap(({ show }) => show),
    );
  return {
    register(
      id: string,
      onReady: Source["onReady"],
      onError: Source["onError"],
    ) {
      const source: Source = { id, load: [], show: [], onReady, onError };
      sources.add(source);
      const belongs = (tile: SplatTilePages) => owners.get(tile) === source;
      const coverage = layer.addTerrainCoverageSource(belongs);
      return {
        terrainCoverage: {
          getTiles: coverage.getTiles,
          draw: coverage.draw,
          top: coverage.top,
        },
        ready: layer.ready,
        retain: layer.retain,
        applyColors: layer.applyColors,
        setTiles(
          load: readonly SplatTilePages[],
          show: readonly SplatTilePages[],
        ) {
          for (const tile of load) owners.set(tile, source);
          for (const tile of show) owners.set(tile, source);
          source.load = load;
          source.show = show;
          publish();
        },
        drawnTiles: () => layer.drawnTiles().filter(belongs),
        pick: (camera: SceneCamera, x: number, y: number) =>
          layer.pick(camera, x, y, belongs),
        release() {
          if (!sources.delete(source)) return;
          coverage.release();
          if (sources.size) publish();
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
  ReturnType<typeof createSharedSplatLayer>
>();

export const registerSplatSource = (
  host: SceneHost,
  id: string,
  onReady: Source["onReady"],
  onError: Source["onError"],
  quality?: SplatQuality,
) => {
  let scene = shared.get(host);
  if (!scene) {
    scene = createSharedSplatLayer(host, quality);
    shared.set(host, scene);
  }
  return scene.register(id, onReady, onError);
};

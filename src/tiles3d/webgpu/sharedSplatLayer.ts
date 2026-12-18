import { fallbackBudgets } from "../../core/deviceBudgets";
import type { SceneCamera } from "../../core/sceneCamera";
import type { SceneHost } from "../../webgpu/sceneHost";
import {
  shareLayerPerHost,
  type HostLayerSources,
} from "../../webgpu/sharedHostLayer";
import type { SplatTilePages } from "../splatPageData";
import { createSplatPageLayer, type SplatQuality } from "./splatPageLayer";

type Source = {
  readonly id: string;
  load: readonly SplatTilePages[];
  show: readonly SplatTilePages[];
  readonly onReady: () => void;
  readonly onError: (error: unknown) => void;
};

const makeSplatLayer = (
  viewHost: SceneHost,
  {
    sources: sourceList,
    owners: resourceOwners,
  }: HostLayerSources<SplatTilePages, Source>,
  quality?: SplatQuality,
) => {
  const layer = createSplatPageLayer({
    renderer: viewHost.renderer,
    device: viewHost.webGpuDevice,
    resources: viewHost.resources,
    quality,
    motionCutoff: () => viewHost.interactionLimits()?.alphaCutoff ?? 0,
    maximumSplats: () =>
      viewHost.budgets()?.budgets.splats ?? fallbackBudgets.splats,
    member: (tile) => resourceOwners.get(tile)?.id,
    onReady: (tile) => resourceOwners.get(tile)?.onReady(),
    sameSource: (a, b) => resourceOwners.get(a) === resourceOwners.get(b),
    onError(error) {
      for (const source of sourceList) source.onError(error);
    },
  });
  const publish = () =>
    layer.setTiles(
      [...sourceList].flatMap(({ load }) => load),
      [...sourceList].flatMap(({ show }) => show),
    );
  return { layer, publish, owners: resourceOwners, left: publish };
};

const attachSplatLayer = shareLayerPerHost(makeSplatLayer);

export const registerSplatSource = (
  host: SceneHost,
  id: string,
  onReady: Source["onReady"],
  onError: Source["onError"],
  quality?: SplatQuality,
) => {
  const inputSource: Source = { id, load: [], show: [], onReady, onError };
  const { shared, belongs, leave } = attachSplatLayer(
    host,
    inputSource,
    quality,
  );
  const { layer: mapLayer, publish, owners } = shared;
  const coverage = mapLayer.addTerrainCoverageSource(belongs);
  return {
    terrainCoverage: {
      getTiles: coverage.getTiles,
      draw: coverage.draw,
      top: coverage.top,
    },
    refreshOrigins() {
      mapLayer.refreshOrigins(belongs);
      coverage.invalidateBounds();
    },
    ready: mapLayer.ready,
    retain: mapLayer.retain,
    coverageCutoff: mapLayer.coverageCutoff,
    applyColors: mapLayer.applyColors,
    setTiles(
      load: readonly SplatTilePages[],
      display: readonly SplatTilePages[],
    ) {
      for (const mapTile of load) owners.set(mapTile, inputSource);
      for (const mapTile of display) owners.set(mapTile, inputSource);
      inputSource.load = load;
      inputSource.show = display;
      publish();
    },
    drawnTiles: () => mapLayer.drawnTiles().filter(belongs),
    pick: (viewCamera: SceneCamera, tileX: number, tileY: number) =>
      mapLayer.pick(viewCamera, tileX, tileY, belongs),
    release() {
      if (leave()) coverage.release();
    },
  };
};

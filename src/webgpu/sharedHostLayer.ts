import type { RenderLayer } from "../core/renderLayer";
import type { SceneHost } from "./sceneHost";

export type HostLayerSources<Tile extends object, Source> = {
  readonly sources: ReadonlySet<Source>;
  /** Last source to publish each tile. */
  readonly owners: WeakMap<Tile, Source>;
};

type SharedRenderLayer<Source> = {
  readonly layer: RenderLayer;
  /** Drop a source while the layer remains active. */
  readonly left: (inputSource: Source) => void;
};

/** Attach the layer on first use and remove it with the last source. */
export const shareLayerPerHost = <
  Tile extends object,
  Source,
  Shared extends SharedRenderLayer<Source>,
  Args extends unknown[],
>(
  create: (
    viewHost: SceneHost,
    sourceList: HostLayerSources<Tile, Source>,
    ...params: Args
  ) => Shared,
) => {
  const layersByHost = new WeakMap<
    SceneHost,
    {
      readonly shared: Shared;
      readonly sources: Set<Source>;
      readonly owners: WeakMap<Tile, Source>;
    }
  >();
  return (viewHost: SceneHost, inputSource: Source, ...params: Args) => {
    let registration = layersByHost.get(viewHost);
    if (!registration) {
      const registry = {
        sources: new Set<Source>(),
        owners: new WeakMap<Tile, Source>(),
      };
      registration = {
        ...registry,
        shared: create(viewHost, registry, ...params),
      };
      viewHost.addLayer(registration.shared.layer);
      layersByHost.set(viewHost, registration);
    }
    const { shared, sources, owners } = registration;
    sources.add(inputSource);
    return {
      shared,
      belongs: (mapTile: Tile) => owners.get(mapTile) === inputSource,
      /** Return true only when a source was removed. */
      leave() {
        if (!sources.delete(inputSource)) return false;
        if (sources.size) shared.left(inputSource);
        else {
          layersByHost.delete(viewHost);
          viewHost.removeLayer(shared.layer);
        }
        return true;
      },
    };
  };
};

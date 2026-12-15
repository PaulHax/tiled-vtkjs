import type { StyleSpecification } from "../vector/style/compileStyle";
import { loadStyle, type StyleRequestOptions } from "../vector/style/loadStyle";
import type { UnsupportedFeature } from "../vector/style/support";
import {
  createVectorImagery,
  type VectorImageryOptions,
  type VectorImagerySource,
} from "../vector/vectorImagery";

export type VectorBasemapOptions = StyleRequestOptions &
  VectorImageryOptions & {
    /** MapLibre style object or URL. */
    readonly style: string | StyleSpecification;
    /** Called for each feature the renderer skips. */
    readonly onUnsupported?: (mapFeature: UnsupportedFeature) => void;
    /** Set to false to hide text and icons. */
    readonly labels?: boolean;
  };

export type LoadedVectorBasemap = Readonly<{
  source: VectorImagerySource;
  unsupported: readonly UnsupportedFeature[];
  labels: boolean;
}>;

/** Mounting the globe starts the style request. */
export type VectorBasemap = {
  readonly kind: "vector-basemap";
  load(abortSignal: AbortSignal): Promise<LoadedVectorBasemap>;
};

/**
 * Unpainted areas reveal earlier imagery layers. Text and icons stay upright
 * and disappear behind closer geometry.
 */
export const vectorBasemap = ({
  style: mapStyle,
  allowedOrigins: trustedOrigins,
  requestRules,
  onUnsupported,
  labels: captions = true,
  ...imagery
}: VectorBasemapOptions): VectorBasemap => ({
  kind: "vector-basemap",
  async load(abortSignal) {
    const compiled = await loadStyle(mapStyle, {
      allowedOrigins: trustedOrigins,
      requestRules,
      signal: abortSignal,
    });
    const source = createVectorImagery(compiled, imagery);
    const unsupported = [...compiled.unsupported];
    for (const layer of compiled.layers) {
      if (layer.source === undefined || layer.source === source.source)
        continue;
      unsupported.push({
        path: `layers[${layer.styleIndex}].source`,
        reason: "A basemap can use only one vector source",
      });
    }
    try {
      for (const feature of unsupported) onUnsupported?.(feature);
    } catch (error) {
      source.dispose();
      throw error;
    }
    return { source, unsupported, labels: captions };
  },
});

import { keyAtZoom, type TileId } from "../core/webMercator";
import type { ResolvedVectorSource } from "./style/compileStyle";
import type { VectorTileData } from "./tile/vectorTileData";

export type VectorRenderTile = Readonly<{
  data: VectorTileData;
  zoom: number;
  pixelRatio: number;
}>;

/** A tile spans 512 CSS pixels at its own zoom and doubles with each style level. */
export const styleZoomAt = (z: number, cssPixels: number): number =>
  Math.round((z + Math.log2(cssPixels / 512)) * 1e6) / 1e6;

const STYLE_ZOOM_STEP = 0.25;

/** Quantize style zoom so small camera moves share a paint result. */
export const paintedCssPixels = (z: number, cssPixels: number): number => {
  const zoomLevel =
    Math.round(styleZoomAt(z, cssPixels) / STYLE_ZOOM_STEP) * STYLE_ZOOM_STEP;
  return 512 * 2 ** (zoomLevel - z);
};

/** Pick the ancestor at the floored style zoom within the source and render limits. */
export const dataTileAt = (
  mapTile: TileId,
  zoomLevel: number,
  inputSource: Pick<ResolvedVectorSource, "minzoom" | "maxzoom">,
): TileId =>
  keyAtZoom(
    mapTile,
    Math.max(
      0,
      inputSource.minzoom,
      Math.min(inputSource.maxzoom, Math.floor(zoomLevel)),
    ),
  );

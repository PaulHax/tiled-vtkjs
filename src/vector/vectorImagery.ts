import type { TileId } from "../core/webMercator";
import type {
  GeneratedImagerySource,
  PaintedImageryTile,
} from "../surface/imagery";
import {
  dataTileAt,
  paintedCssPixels,
  styleZoomAt,
  type VectorRenderTile,
} from "./renderTile";
import type { LoadedStyle } from "./style/loadStyle";
import {
  vectorTileDataBytes,
  type VectorTileData,
} from "./tile/vectorTileData";
import { fetchVectorTile, vectorTileUrl } from "./tile/vectorTileRequest";
import { createVectorTileWorkers } from "./tile/vectorTileWorkers";
import { createTilePainter } from "./webgpu/tilePainter";

export type VectorImageryOptions = Readonly<{
  /** Texels per side (512 by default). */
  tileSize?: number;
  /** Render zoom ceiling (22 by default). */
  maxZoom?: number;
  /** Cache up to 128 rendered tiles by default. */
  maximumTiles?: number;
  /** Uses the device pixel ratio unless specified. */
  texelUnits?: "css" | "device";
  targetTexelSize?: number;
}>;

export type VectorImagerySource = GeneratedImagerySource<VectorTileData> & {
  readonly style: LoadedStyle;
  /** A plain background needs no tile source. */
  readonly source?: string;
  dispose(): void;
};

const emptyTile = (mapTile: TileId): VectorTileData => ({
  tile: mapTile,
  fillVertices: new Int16Array(0),
  lineVertices: new ArrayBuffer(0),
  fillIndices: new Uint32Array(0),
  lineIndices: new Uint32Array(0),
  fills: [],
  lines: [],
  symbols: [],
  symbolCoordinates: new Int32Array(0),
  symbolParts: new Uint32Array(0),
  glyphs: [],
});

/**
 * Workers tessellate layers from the first active vector source. The GPU drapes them
 * over terrain. Other sources contribute no layers.
 */
export const createVectorImagery = (
  mapStyle: LoadedStyle,
  {
    tileSize: tilePixels = 512,
    maxZoom = 22,
    maximumTiles = 128,
    texelUnits = "device",
    targetTexelSize,
  }: VectorImageryOptions = {},
): VectorImagerySource => {
  const sourceId = mapStyle.layers.find((layer) => layer.source)?.source;
  const source =
    sourceId === undefined ? undefined : mapStyle.sources[sourceId];
  const decoders = createVectorTileWorkers(mapStyle);
  const minZoom = source?.minzoom ?? 0;
  const attributions = mapStyle.attributions.length
    ? mapStyle.attributions
    : undefined;

  return {
    kind: "generated",
    style: mapStyle,
    ...(sourceId === undefined ? {} : { source: sourceId }),
    tileSize: tilePixels,
    maxZoom,
    maximumTiles,
    texelUnits,
    ...(targetTexelSize === undefined ? {} : { targetTexelSize }),
    ...(minZoom > 0 ? { minZoom } : {}),
    ...(source?.bounds ? { coverage: source.bounds } : {}),
    dataTile: (tile, cssPixels) =>
      source
        ? dataTileAt(tile, styleZoomAt(tile.z, cssPixels), source)
        : { z: 0, x: 0, y: 0 },
    request(mapTile) {
      if (!source || sourceId === undefined)
        return { lane: "decode", run: () => ({ value: emptyTile(mapTile) }) };
      const url = vectorTileUrl(source, mapTile);
      return {
        lane: "network",
        url,
        async run(abortSignal) {
          const byteView = await fetchVectorTile(
            mapStyle.requestPolicy,
            url,
            abortSignal,
          );
          if (byteView.byteLength === 0) return { value: emptyTile(mapTile) };
          return {
            next: {
              lane: "decode",
              run: async (abortSignal) => ({
                value: await decoders.decode(
                  { source: sourceId, tile: mapTile, bytes: byteView },
                  abortSignal,
                ),
              }),
            },
          };
        },
      };
    },
    byteLength: vectorTileDataBytes,
    paintedShown: (tile, cssPixels) => paintedCssPixels(tile.z, cssPixels),
    image(tile, data, cssPixels): PaintedImageryTile {
      const painted: VectorRenderTile = {
        data,
        zoom: styleZoomAt(tile.z, cssPixels),
        pixelRatio: tilePixels / cssPixels,
      };
      return { tile, size: tilePixels, attributions, painted };
    },
    painter: (device) => createTilePainter(device, mapStyle.layers),
    dispose: () => decoders.dispose(),
  };
};

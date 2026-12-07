import type { Attribution } from "../core/attribution";
import { WGS84_A } from "../core/ellipsoid";
import { readRgbaTile } from "./imagePixels";
import type { GeodeticRectangle, TileId } from "../core/webMercator";

export type RasterSource = {
  readonly attribution?: Attribution;
  readonly template: string;
  readonly tileSize: number;
  readonly minZoom?: number;
  /** Geographic coverage in radians. Uncovered regions use lower layers. */
  readonly coverage?: GeodeticRectangle;
  /** Exact RGB value advertised by a source for missing pixels. */
  readonly noDataRgb?: readonly [number, number, number];
  readonly maxZoom: number;
  readonly scheme?: "xyz" | "tms";
  /** Optional prefix for WMTS matrix identifiers such as EPSG:3857:<zoom>. */
  readonly matrixPrefix?: string;
  /** Limit visible tiles and their fallback chain to the renderer's page capacity. */
  readonly maximumTiles: number;
  readonly targetTexelSize?: number;
  readonly texelUnits?: "css" | "device";
};

export type RasterImage = {
  readonly attribution?: Attribution;
  readonly tile: TileId;
  readonly size: number;
  /** Row-major, top-left origin, premultiplied RGBA8. */
  readonly pixels: Uint8Array;
};

const WEB_MERCATOR_HALF = Math.PI * WGS84_A;

export const rasterTileUrl = (
  source: Pick<RasterSource, "template" | "scheme" | "matrixPrefix">,
  tile: TileId,
): string => {
  const { x, y, z } = tile;
  const count = 2 ** z;
  const span = (2 * WEB_MERCATOR_HALF) / count;
  const row = source.scheme === "tms" ? count - 1 - y : y;
  const west = x * span - WEB_MERCATOR_HALF;
  const north = WEB_MERCATOR_HALF - y * span;
  const values: Record<string, string> = {
    x: String(x),
    y: String(row),
    z: String(z),
    TileCol: String(x),
    TileRow: String(row),
    TileMatrix: `${source.matrixPrefix ?? ""}${z}`,
    "bbox-epsg-3857": [west, north - span, west + span, north].join(","),
  };
  return source.template.replace(
    /\{([^}]+)\}/g,
    (token, key: string) => values[key] ?? token,
  );
};

export const decodeRasterImage = async (
  blob: Blob,
  tile: TileId,
  size: number,
  noDataRgb?: RasterSource["noDataRgb"],
): Promise<RasterImage> => {
  const data = await readRgbaTile(blob, size);
  const pixels = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < data.length; i += 4) {
    const alpha =
      noDataRgb &&
      data[i] === noDataRgb[0] &&
      data[i + 1] === noDataRgb[1] &&
      data[i + 2] === noDataRgb[2]
        ? 0
        : data[i + 3]!;
    if (alpha === 255) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      pixels[i + channel] = Math.round((data[i + channel]! * alpha) / 255);
    }
    pixels[i + 3] = alpha;
  }
  return { tile, size, pixels };
};

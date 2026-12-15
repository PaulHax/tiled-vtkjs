import type { Attribution } from "../core/attribution";
import type { LoadStage } from "../core/stream/loadStages";
import type { TileId } from "../core/webMercator";
import type { RasterSource } from "./rasterImagery";

type ImageryHeader = Readonly<{
  /** Credit shown with the image. */
  attributions?: readonly Attribution[];
  tile: TileId;
  size: number;
}>;

/** Pixels in upload order. */
export type DecodedImageryTile = ImageryHeader & {
  /** RGBA8, premultiplied, top row first. */
  readonly pixels: Uint8Array;
  readonly painted?: undefined;
};

/** Input for GPU painting. */
export type PaintedImageryTile = ImageryHeader & {
  readonly pixels?: undefined;
  readonly painted: unknown;
};

/**
 * Pixel changes require a new object because page bindings key on identity.
 */
export type ImageryTile = DecodedImageryTile | PaintedImageryTile;

/** Raster pages own one painter per device. */
export type ImageryPainter<Data = unknown> = {
  /**
   * Paint the full base level of one rgba8unorm layer, top left first, with
   * premultiplied alpha. The queue uses this encoder to build mipmaps. A new
   * device may inherit images from an earlier painter.
   */
  paint(
    commandEncoder: GPUCommandEncoder,
    destination: GPUTextureView,
    bitmap: PaintedImageryTile,
  ): void;
  /**
   * Eviction drops GPU copies, including data this painter never saw. Repaint
   * evicted data without retaining it.
   */
  release(payload: Data): void;
  /** GPU bytes beyond the page allocation. */
  residentBytes(): number;
  dispose(): void;
};

/** Each image draws from one data tile under the usual raster limits. */
export type GeneratedImagerySource<Data = unknown> = Omit<
  RasterSource,
  "kind" | "template" | "scheme" | "matrixPrefix" | "noDataRgb"
> & {
  readonly kind: "generated";
  /**
   * Choose a data tile deterministically. Width is nominal unless paintedShown
   * overrides it.
   */
  dataTile(mapTile: TileId, shown: number): TileId;
  /** Schedule through the scene. */
  request(dataTile: TileId): LoadStage<Data>;
  /** CPU bytes held in cache. */
  byteLength(payload: Data): number;
  /**
   * Build a tileSize image cheaply and without side effects. Matching data and
   * CSS width reuse the cached image.
   */
  image(mapTile: TileId, payload: Data, shown: number): PaintedImageryTile;
  /**
   * Optionally round measured CSS widths into stable paint sizes. Must be
   * pure. Defaults to nominal sizing.
   */
  paintedShown?(mapTile: TileId, shown: number): number;
  painter(gpuDevice: GPUDevice): ImageryPainter<Data>;
};

export type ImagerySource = RasterSource | GeneratedImagerySource;

import type { TileId } from "../../core/webMercator";

/** Layer span in the triangle list. */
export type DrawRange = Readonly<{
  /** Layer position in the compiled style. */
  layer: number;
  /** First index in the corresponding geometry buffer. */
  firstIndex: number;
  indexCount: number;
}>;

export type SymbolGeometryType = "point" | "line" | "polygon";

/** Symbol data evaluated at source zoom. */
export type SymbolFeature = Readonly<{
  layer: number;
  /** Tile-local index in the source layer. */
  feature: number;
  id?: number;
  type: SymbolGeometryType;
  /** Anchor indices count points rather than scalars. */
  pointFirst: number;
  pointCount: number;
  /** Each consecutive pair bounds one path. */
  firstPart: number;
  partCount: number;
  /** Drop labels that transform to an empty string. */
  text?: string;
  /** Font names for the label joined by commas. */
  fontStack?: string;
  sortKey?: number;
  /** Retain expression inputs only. */
  properties: Readonly<Record<string, string | number | boolean>>;
}>;

/** Code points in ascending order for this stack. */
export type GlyphDependency = {
  readonly fontStack: string;
  readonly codePoints: Uint32Array<ArrayBuffer>;
};

/**
 * Each array transfers independently. Coordinates span 8192 units with y down. The GPU
 * clips overflow. Fills use two-sided sint16x2 positions. Each 12-byte little-endian
 * stroke vertex packs position (sint16x2), extrusion (snorm8x2 at 63/127), flags (round
 * bit 0, up bit 1), one pad byte and twice the distance (uint32). Layers may reuse
 * absolute uint32 index ranges. Outlines form closed paths with miter joins.
 */
export type VectorTileData = Readonly<{
  tile: TileId;
  fillVertices: Int16Array<ArrayBuffer>;
  lineVertices: ArrayBuffer;
  fillIndices: Uint32Array<ArrayBuffer>;
  lineIndices: Uint32Array<ArrayBuffer>;
  /** Style order without empty layers. */
  fills: readonly DrawRange[];
  lines: readonly DrawRange[];
  /** Layer order, then feature order. */
  symbols: readonly SymbolFeature[];
  /** Interleaved tile coordinates. */
  symbolCoordinates: Int32Array<ArrayBuffer>;
  /** Point boundaries for paths. */
  symbolParts: Uint32Array<ArrayBuffer>;
  glyphs: readonly GlyphDependency[];
}>;

// Budget two bytes per character plus container overhead.
const BYTES_PER_OBJECT = 64;
const BYTES_PER_PROPERTY = 16;
const stringBytes = (content: string | undefined) => 2 * (content?.length ?? 0);

const symbolBytes = (labelSymbol: SymbolFeature) => {
  let totalBytes =
    BYTES_PER_OBJECT +
    stringBytes(labelSymbol.text) +
    stringBytes(labelSymbol.fontStack);
  for (const [fieldName, inputValue] of Object.entries(labelSymbol.properties))
    totalBytes +=
      BYTES_PER_PROPERTY +
      stringBytes(fieldName) +
      (typeof inputValue === "string" ? stringBytes(inputValue) : 8);
  return totalBytes;
};

export const vectorTileDataTransfer = (
  payload: VectorTileData,
): ArrayBuffer[] => [
  payload.fillVertices.buffer,
  payload.lineVertices,
  payload.fillIndices.buffer,
  payload.lineIndices.buffer,
  payload.symbolCoordinates.buffer,
  payload.symbolParts.buffer,
  ...payload.glyphs.map(({ codePoints: charCodes }) => charCodes.buffer),
];

/** Includes the estimated cost of symbols. */
export const vectorTileDataBytes = (data: VectorTileData): number =>
  data.symbols.reduce(
    (accumulator, labelSymbol) => accumulator + symbolBytes(labelSymbol),
    0,
  ) +
  vectorTileDataTransfer(data).reduce(
    (sum, buffer) => sum + buffer.byteLength,
    0,
  );

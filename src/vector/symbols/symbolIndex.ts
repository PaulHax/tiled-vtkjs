/** Cull labels in tile-space groups. */

import { VECTOR_TILE_EXTENT } from "../mvt/vectorTile";
import type { VectorTileData } from "../tile/vectorTileData";

export const SYMBOL_CELLS = 8;
const CELL_SIZE = VECTOR_TILE_EXTENT / SYMBOL_CELLS;

export type LayerSymbols = {
  /** Cells follow row order and contain ascending feature IDs. */
  readonly cells: readonly (readonly number[])[];
  /** Features crossing cells form a separate sorted list. */
  readonly loose: readonly number[];
};

export type SymbolIndex = {
  readonly layers: ReadonlyMap<number, LayerSymbols>;
  /** Each feature stores [xmin, ymin, xmax, ymax] in tile units. */
  readonly bounds: Float64Array;
};

const indexData = new WeakMap<VectorTileData, SymbolIndex>();

const build = (payload: VectorTileData): SymbolIndex => {
  const { symbols: mapSymbols, symbolCoordinates, symbolParts } = payload;
  const extent = new Float64Array(4 * mapSymbols.length);
  const mapLayers = new Map<number, { cells: number[][]; loose: number[] }>();
  mapSymbols.forEach((symbol, symbolIndex) => {
    let localX1 = Infinity;
    let localY1 = Infinity;
    let localX2 = -Infinity;
    let localY2 = -Infinity;
    const includePoints = (first: number, end: number) => {
      for (let position = first; position < end; position++) {
        const x = symbolCoordinates[2 * position]!;
        const y = symbolCoordinates[2 * position + 1]!;
        if (x < localX1) localX1 = x;
        if (x > localX2) localX2 = x;
        if (y < localY1) localY1 = y;
        if (y > localY2) localY2 = y;
      }
    };
    includePoints(symbol.pointFirst, symbol.pointFirst + symbol.pointCount);
    if (symbol.partCount > 0)
      includePoints(
        symbolParts[symbol.firstPart]!,
        symbolParts[symbol.firstPart + symbol.partCount]!,
      );
    const offset = symbolIndex * 4;
    extent[offset] = localX1;
    extent[offset + 1] = localY1;
    extent[offset + 2] = localX2;
    extent[offset + 3] = localY2;
    let mapLayer = mapLayers.get(symbol.layer);
    if (!mapLayer) {
      mapLayer = {
        cells: Array.from({ length: SYMBOL_CELLS ** 2 }, () => []),
        loose: [],
      };
      mapLayers.set(symbol.layer, mapLayer);
    }
    const column = Math.floor(localX1 / CELL_SIZE);
    const row = Math.floor(localY1 / CELL_SIZE);
    if (
      localX1 <= localX2 &&
      column === Math.floor(localX2 / CELL_SIZE) &&
      row === Math.floor(localY2 / CELL_SIZE) &&
      column >= 0 &&
      column < SYMBOL_CELLS &&
      row >= 0 &&
      row < SYMBOL_CELLS
    )
      mapLayer.cells[row * SYMBOL_CELLS + column]!.push(symbolIndex);
    else mapLayer.loose.push(symbolIndex);
  });
  return { layers: mapLayers, bounds: extent };
};

export const symbolIndexOf = (payload: VectorTileData): SymbolIndex => {
  let spatialIndex = indexData.get(payload);
  if (!spatialIndex) indexData.set(payload, (spatialIndex = build(payload)));
  return spatialIndex;
};

/** Test spanning features separately from whole cells. */
export const symbolsNear = (
  spatialIndex: SymbolIndex,
  mapLayer: number,
  cellShows: (gridCell: number) => boolean,
  boundsShow: (
    localX1: number,
    localY1: number,
    localX2: number,
    localY2: number,
  ) => boolean,
): number[] => {
  const mapSymbols = spatialIndex.layers.get(mapLayer);
  if (!mapSymbols) return [];
  const matches: number[] = [];
  mapSymbols.cells.forEach((gridCell, at) => {
    if (gridCell.length > 0 && cellShows(at))
      for (const index of gridCell) matches.push(index);
  });
  const { bounds: extent } = spatialIndex;
  for (const symbol of mapSymbols.loose)
    if (
      extent[4 * symbol]! <= extent[4 * symbol + 2]! &&
      boundsShow(
        extent[4 * symbol]!,
        extent[4 * symbol + 1]!,
        extent[4 * symbol + 2]!,
        extent[4 * symbol + 3]!,
      )
    )
      matches.push(symbol);
  return matches.sort((a, b) => a - b);
};

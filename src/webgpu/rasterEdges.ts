import { RASTER_PAGE_SLOT_STRIDE, type RasterPatchCells } from "./rasterPage";

type Atlas = {
  readonly layer: number;
  readonly array: number;
  readonly texture: GPUTexture;
};

type EdgeSide = 0 | 1 | 2 | 3;
type CoverageEdge = {
  readonly start: number;
  readonly end: number;
  readonly zoom: number;
  readonly imageStart: number;
  readonly imageSize: number;
  readonly imageEdge: boolean;
  readonly address: number;
};
type EdgeLine = { low: CoverageEdge[]; high: CoverageEdge[] };
type EdgeSpan = { start: number; end: number; mip: number };

const sameCoverage = (
  a: readonly (readonly RasterPatchCells[])[],
  b: readonly (readonly RasterPatchCells[])[],
) =>
  a.length === b.length &&
  a.every((layer, layerIndex) => {
    const other = b[layerIndex]!;
    return (
      layer.length === other.length &&
      layer.every(({ patch, cells }, index) => {
        const next = other[index]!;
        return (
          patch === next.patch &&
          cells.length === next.cells.length &&
          cells.every(({ cell, image, address }, cellIndex) => {
            const before = next.cells[cellIndex]!;
            return (
              address === before.address &&
              image === before.image &&
              cell.z === before.cell.z &&
              cell.x === before.cell.x &&
              cell.y === before.cell.y
            );
          })
        );
      })
    );
  });

const collectEdges = (
  coverage: readonly RasterPatchCells[],
  add: (address: number, side: EdgeSide, span: EdgeSpan) => void,
) => {
  const first = coverage[0]?.cells[0]?.image.tile.z;
  if (
    !coverage.some(({ cells }) =>
      cells.some(({ image }) => image.tile.z !== first),
    )
  )
    return;

  const vertical = new Map<number, EdgeLine>();
  const horizontal = new Map<number, EdgeLine>();
  const lineAt = (lines: Map<number, EdgeLine>, coordinate: number) => {
    let line = lines.get(coordinate);
    if (!line) lines.set(coordinate, (line = { low: [], high: [] }));
    return line;
  };
  for (const { cells } of coverage) {
    for (const { cell, image, address } of cells) {
      const size = 2 ** -cell.z;
      const x = cell.x * size;
      const y = cell.y * size;
      const imageSize = 2 ** -image.tile.z;
      const imageX = image.tile.x * imageSize;
      const imageY = image.tile.y * imageSize;
      const edge = (
        start: number,
        imageStart: number,
        imageEdge: boolean,
      ): CoverageEdge => ({
        start,
        end: start + size,
        imageStart,
        imageSize,
        imageEdge,
        address,
        zoom: image.tile.z,
      });
      // Only longitude wraps. At the poles there is no imagery across the edge.
      lineAt(vertical, x).high.push(edge(y, imageY, x === imageX));
      lineAt(vertical, x + size === 1 ? 0 : x + size).low.push(
        edge(y, imageY, x + size === imageX + imageSize),
      );
      lineAt(horizontal, y).high.push(edge(x, imageX, y === imageY));
      lineAt(horizontal, y + size).low.push(
        edge(x, imageX, y + size === imageY + imageSize),
      );
    }
  }

  const overlap = (
    lines: Map<number, EdgeLine>,
    lowSide: EdgeSide,
    highSide: EdgeSide,
  ) => {
    for (const { low, high } of lines.values()) {
      if (!low.length || !high.length) continue;
      low.sort((a, b) => a.start - b.start);
      high.sort((a, b) => a.start - b.start);
      let i = 0;
      let j = 0;
      while (i < low.length && j < high.length) {
        const a = low[i]!;
        const b = high[j]!;
        const start = Math.max(a.start, b.start);
        const end = Math.min(a.end, b.end);
        if (start < end && a.zoom !== b.zoom) {
          const fine = a.zoom > b.zoom ? a : b;
          // Subdivision inside one image has no texture edge to blend.
          if (fine.imageEdge)
            add(fine.address, fine === a ? lowSide : highSide, {
              start: (start - fine.imageStart) / fine.imageSize,
              end: (end - fine.imageStart) / fine.imageSize,
              mip: Math.abs(a.zoom - b.zoom),
            });
        }
        if (a.end <= b.end) i += 1;
        if (b.end <= a.end) j += 1;
      }
    }
  };
  overlap(vertical, 1, 0);
  overlap(horizontal, 3, 2);
};

export const createRasterEdgeLayout = () => {
  let previousCoverage: readonly (readonly RasterPatchCells[])[] = [];
  let previousTextures: readonly Atlas[] = [];
  let layout:
    | {
        readonly records: Float32Array<ArrayBuffer>;
        readonly textureOffsets: readonly number[];
        readonly addresses: readonly ReadonlySet<number>[];
      }
    | undefined;
  return (
    coverage: readonly (readonly RasterPatchCells[])[],
    textures: readonly Atlas[],
  ) => {
    if (
      textures.length === previousTextures.length &&
      textures.every(
        ({ layer, array, texture }, i) =>
          layer === previousTextures[i]!.layer &&
          array === previousTextures[i]!.array &&
          texture === previousTextures[i]!.texture,
      ) &&
      sameCoverage(previousCoverage, coverage)
    )
      return layout;

    previousCoverage = coverage;
    previousTextures = textures;
    let slotCount = 0;
    const pages = new Map<number, Map<number, number>>();
    const textureOffsets = textures.map(({ layer, array, texture }) => {
      let offsets = pages.get(layer);
      if (!offsets) pages.set(layer, (offsets = new Map()));
      const offset = slotCount;
      offsets.set(array, offset);
      slotCount += texture.depthOrArrayLayers;
      return offset;
    });
    const edges = new Map<number, EdgeSpan[]>();
    const addresses = coverage.map(() => new Set<number>());
    coverage.forEach((layer, layerIndex) =>
      collectEdges(layer, (address, side, span) => {
        const page = Math.floor(address / RASTER_PAGE_SLOT_STRIDE);
        const offset = pages.get(layerIndex)?.get(page);
        if (offset === undefined) return;
        const slot = (address % RASTER_PAGE_SLOT_STRIDE) - 1;
        const index = (offset + slot) * 4 + side;
        let spans = edges.get(index);
        if (!spans) edges.set(index, (spans = []));
        spans.push(span);
        addresses[layerIndex]!.add(address);
      }),
    );
    if (!edges.size) return (layout = undefined);

    const headers = new Float32Array(slotCount * 4);
    const spans: number[] = [];
    for (const [edge, entries] of edges) {
      entries.sort((a, b) => a.start - b.start);
      headers[edge] = slotCount + spans.length / 4;
      let previous: EdgeSpan | undefined;
      for (const entry of entries) {
        if (previous?.mip === entry.mip && previous.end === entry.start) {
          spans[spans.length - 3] = entry.end;
          previous = entry;
          continue;
        }
        if (previous) spans[spans.length - 1] = 1;
        spans.push(entry.start, entry.end, entry.mip, 0);
        previous = entry;
      }
    }
    const records = new Float32Array(headers.length + spans.length);
    records.set(headers);
    records.set(spans, headers.length);
    return (layout = { records, textureOffsets, addresses });
  };
};

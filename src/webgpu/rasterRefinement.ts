import {
  MAX_RASTER_ZOOM,
  RASTER_GRID_SIDE,
  type RasterImage,
} from "../core/rasterImagery";
import type { Plane } from "../core/sceneCamera";
import type { SurfacePatch } from "../core/surfacePatch";
import { tileChildren, type TileId } from "../core/webMercator";
import type { FineRasterSample, RasterCell } from "./rasterPage";

const NODE_WORDS = 8;
export const RASTER_NODE_BYTES = NODE_WORDS * Float32Array.BYTES_PER_ELEMENT;
export const RASTER_BYTES_PER_IMAGE =
  (MAX_RASTER_ZOOM - Math.log2(RASTER_GRID_SIDE) + 1) * RASTER_NODE_BYTES;

type RasterSample = {
  readonly image: RasterImage;
  readonly address: number;
  readonly u: number;
  readonly v: number;
  readonly scale: number;
};

type RasterNode = {
  image?: FineRasterSample;
  children?: (RasterNode | undefined)[];
};

function insert(node: RasterNode, zoom: number, sample: FineRasterSample) {
  const { tile } = sample.image;
  if (tile.z === zoom) {
    node.image = sample;
    return;
  }
  const divisor = 2 ** (tile.z - zoom - 1);
  const quadrant =
    (Math.floor(tile.y / divisor) % 2) * 2 + (Math.floor(tile.x / divisor) % 2);
  const children = (node.children ??= []);
  insert((children[quadrant] ??= {}), zoom + 1, sample);
}

// Two vec4f values per node: an atlas sample and four one-based child indices.
// A cell points here only when a deeper atlas image covers part of that cell.
export function appendRasterSubtree(
  records: number[],
  cell: TileId,
  ancestor: RasterSample | undefined,
  samples: readonly FineRasterSample[],
  shown: RasterCell[],
): number {
  const root: RasterNode = {};
  for (const sample of samples) insert(root, cell.z, sample);
  const append = (
    tile: TileId,
    node: RasterNode,
    inherited: RasterImage | undefined,
  ): number => {
    const index = records.length;
    const sampled = node.image?.image ?? inherited;
    const fallback = node === root ? ancestor : undefined;
    records.push(
      fallback?.u ?? 0,
      fallback?.v ?? 0,
      fallback?.scale ?? 0,
      node.image?.address ?? fallback?.address ?? 0,
      0,
      0,
      0,
      0,
    );
    if (node.children) {
      for (const [quadrant, childTile] of tileChildren(tile).entries()) {
        const child = node.children[quadrant];
        if (child) {
          records[index + 4 + quadrant] = append(childTile, child, sampled);
        } else if (sampled) {
          shown.push({ image: sampled, cell: childTile });
        }
      }
    } else if (sampled) {
      shown.push({ image: sampled, cell: tile });
    }
    return index / NODE_WORDS + 1;
  };
  return append(cell, root, ancestor?.image);
}

// Include every vertex of the terrain triangles overlapping the imagery cell.
// At patch edges this includes the skirt and any stretched polar cap.
export function rasterCellIntersectsPlanes(
  patch: SurfacePatch,
  cell: TileId,
  planes: readonly Plane[],
): boolean {
  const scale = 2 ** (cell.z - patch.tile.z);
  const { segments, tile } = patch;
  const side = segments + 3;
  const x = cell.x - tile.x * scale;
  const y = cell.y - tile.y * scale;
  const start = (offset: number) =>
    offset === 0 ? 0 : Math.floor((offset * segments) / scale) + 1;
  const end = (offset: number) =>
    offset + 1 === scale
      ? side - 1
      : Math.ceil(((offset + 1) * segments) / scale) + 1;
  const x0 = start(x);
  const y0 = start(y);
  const x1 = end(x);
  const y1 = end(y);
  const positions = patch.renderedPositions ?? patch.scenePositions;
  return planes.every(({ normal: [nx, ny, nz], d }) => {
    for (let row = y0; row <= y1; row += 1) {
      for (let col = x0; col <= x1; col += 1) {
        const i = (row * side + col) * 3;
        const distance =
          positions[i]! * nx +
          positions[i + 1]! * ny +
          positions[i + 2]! * nz +
          d;
        if (distance >= -patch.errors.precision) return true;
      }
    }
    return false;
  });
}

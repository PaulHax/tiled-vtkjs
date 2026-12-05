import { rasterFootprintGrid } from "../core/rasterFootprint";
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
    inherited: Pick<RasterSample, "image" | "address"> | undefined,
  ): number => {
    const index = records.length;
    const sampled = node.image ?? inherited;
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
          shown.push({
            image: sampled.image,
            address: sampled.address,
            cell: childTile,
          });
        }
      }
    } else if (sampled) {
      shown.push({
        image: sampled.image,
        address: sampled.address,
        cell: tile,
      });
    }
    return index / NODE_WORDS + 1;
  };
  return append(cell, root, ancestor);
}

// Include every vertex of the terrain triangles overlapping the imagery cell.
// At patch edges this includes the skirt and any stretched polar cap.
export function rasterCellIntersectsPlanes(
  patch: SurfacePatch,
  cell: TileId,
  planes: readonly Plane[],
): boolean {
  const grid = rasterFootprintGrid(patch, cell);
  if (!grid) return true;
  const {
    stride,
    positions,
    drawn: { left, right, top, bottom },
  } = grid;
  return planes.every(({ normal: [nx, ny, nz], d }) => {
    for (let row = top; row <= bottom; row += 1) {
      for (let col = left; col <= right; col += 1) {
        const i = (row * stride + col) * 3;
        const distance =
          positions[i]! * nx +
          positions[i + 1]! * ny +
          positions[i + 2]! * nz +
          d;
        if (!Number.isFinite(distance) || distance >= -patch.errors.precision)
          return true;
      }
    }
    return false;
  });
}

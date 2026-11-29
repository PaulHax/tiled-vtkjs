import { enuBasis } from "./ellipsoid";
import { boxOccludee, type Occludee } from "./horizon";
import { orientedBoxOfPoints, type OrientedBox } from "./orientedBox";
import { ecefDirectionToScene, type SceneFrame } from "./sceneFrame";
import type { SurfacePatch } from "./surfacePatch";
import { mercatorYToLatitude, tileContains, type TileId } from "./webMercator";

type GridRegion = {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
};

type FootprintGrid = {
  readonly stride: number;
  readonly positions: Float64Array;
  readonly surface: GridRegion;
  readonly drawn: GridRegion;
};

/** Grid vertices of every triangle that can sample a descendant imagery tile. */
export const rasterFootprintGrid = (
  patch: SurfacePatch,
  tile: TileId,
): FootprintGrid | undefined => {
  const { segments, uvs } = patch;
  const scale = 2 ** (tile.z - patch.tile.z);
  const stride = segments + 3;
  const vertices = stride ** 2;
  const positions = patch.renderedPositions ?? patch.scenePositions;
  if (
    !Number.isSafeInteger(segments) ||
    segments < 1 ||
    !Number.isSafeInteger(scale) ||
    scale <= 1 ||
    !Number.isSafeInteger(tile.x) ||
    !Number.isSafeInteger(tile.y) ||
    !tileContains(patch.tile, tile) ||
    uvs?.length !== vertices * 2 ||
    positions?.length !== vertices * 3
  ) {
    return undefined;
  }

  const column = tile.x - patch.tile.x * scale;
  const row = tile.y - patch.tile.y * scale;
  // Search the stored f32 UVs so boundaries between vertices also work for
  // grids whose segment count doesn't divide the imagery grid.
  const findBoundary = (
    coordinate: (vertex: number) => number,
    threshold: number,
    after: boolean,
  ) => {
    let low = 1;
    let high = segments + 2;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const value = coordinate(mid);
      if (!Number.isFinite(value)) return NaN;
      if (value < threshold || (after && value === threshold)) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const u = (vertex: number) => uvs[(stride + vertex) * 2]!;
  const v = (vertex: number) => uvs[(vertex * stride + 1) * 2 + 1]!;
  const start = (coordinate: typeof u, index: number) =>
    Math.max(1, findBoundary(coordinate, index / scale, true) - 1);
  const end = (coordinate: typeof u, index: number) =>
    findBoundary(coordinate, (index + 1) / scale, false);
  const surface = {
    left: start(u, column),
    right: end(u, column),
    top: start(v, row),
    bottom: end(v, row),
  };
  if (
    !(surface.left <= surface.right && surface.right <= segments + 1) ||
    !(surface.top <= surface.bottom && surface.bottom <= segments + 1)
  ) {
    return undefined;
  }
  // The shader clamps UVs to the tile. Edge descendants also sample the
  // adjacent skirt and, at the first and last world rows, the polar cap.
  const drawn = {
    left: column === 0 ? 0 : surface.left,
    right: column + 1 === scale ? stride - 1 : surface.right,
    top: row === 0 ? 0 : surface.top,
    bottom: row + 1 === scale ? stride - 1 : surface.bottom,
  };
  return { stride, positions, surface, drawn };
};

type RasterFootprint = {
  readonly tile: TileId;
  readonly bounds: OrientedBox;
  readonly surfaceBounds: OrientedBox;
  readonly occludee: Occludee | undefined;
};

export const rasterFootprint = (
  frame: SceneFrame,
  patch: SurfacePatch,
  tile: TileId,
): RasterFootprint | undefined => {
  const grid = rasterFootprintGrid(patch, tile);
  if (!grid) return undefined;
  const span = 2 ** tile.z;
  const longitude = ((tile.x + 0.5) / span) * 2 * Math.PI - Math.PI;
  const latitude = mercatorYToLatitude((tile.y + 0.5) / span);
  const { east, north, up } = enuBasis(longitude, latitude);
  const axes = [
    ecefDirectionToScene(frame, east),
    ecefDirectionToScene(frame, north),
    ecefDirectionToScene(frame, up),
  ] as const;
  const boundsOf = ({ left, right, top, bottom }: GridRegion) => {
    const width = (right - left + 1) * 3;
    if (width <= 0 || bottom < top) return undefined;
    const points = new Float64Array(width * (bottom - top + 1));
    for (let row = top; row <= bottom; row += 1) {
      const start = (row * grid.stride + left) * 3;
      const samples = grid.positions.subarray(start, start + width);
      if (!samples.every(Number.isFinite)) return undefined;
      points.set(samples, (row - top) * width);
    }
    return orientedBoxOfPoints(points, axes);
  };
  const { surface, drawn } = grid;
  const surfaceBounds = boundsOf(surface);
  const edge =
    drawn.left !== surface.left ||
    drawn.right !== surface.right ||
    drawn.top !== surface.top ||
    drawn.bottom !== surface.bottom;
  const bounds = edge ? boundsOf(drawn) : surfaceBounds;
  if (!bounds || !surfaceBounds) return undefined;
  const minimumHeight =
    patch.horizonMinimumHeight ?? patch.occludee?.minimumHeight;
  return {
    tile,
    bounds,
    surfaceBounds,
    occludee:
      minimumHeight === undefined
        ? undefined
        : boxOccludee(frame, bounds, minimumHeight),
  };
};

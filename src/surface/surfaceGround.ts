import { geodeticNormal } from "../core/ellipsoid";
import type { Vec3 } from "../core/geometry";
import { finitePositive } from "../core/numeric";
import { orientedBoxOfPoints, type OrientedBox } from "../core/orientedBox";
import type { SceneCamera } from "../core/sceneCamera";
import { cross } from "../core/vec3";
import {
  ecefDirectionToScene,
  sceneToGeodetic,
  type SceneFrame,
} from "../core/sceneFrame";
import {
  mercatorYToLatitude,
  tileRectangle,
  type TileId,
} from "../core/webMercator";
import { exaggerateHeight, type SurfacePatch } from "./surfacePatch";

const CHAIN_SPACING = 4;

/**
 * Fallback grids and height bounds come from the root and every fourth level
 * back from maxData.
 */
export const isChainLevel = (localZ: number, dataLimit: number): boolean =>
  localZ === 0 ||
  (localZ <= dataLimit && (dataLimit - localZ) % CHAIN_SPACING === 0);

/**
 * Use one quadrant of the parent grid until maxZoom, then the full tile grid.
 * Never exceed maxData.
 */
export const geometryLevel = (
  localZ: number,
  dataLimit: number,
  maxZoom: number,
): number =>
  Math.min(dataLimit, localZ >= maxZoom ? localZ : Math.max(0, localZ - 1));

/**
 * Round the target height to meters for missing ground. Use the origin if the
 * camera has no focus distance.
 */
export const priorHeight = (
  frameState: SceneFrame,
  viewCamera: SceneCamera,
): number => {
  const { eye, forward, focusDistance } = viewCamera;
  if (!finitePositive(focusDistance)) return frameState.origin.height;
  return Math.round(
    sceneToGeodetic(frameState, [
      eye[0] + forward[0] * focusDistance,
      eye[1] + forward[1] * focusDistance,
      eye[2] + forward[2] * focusDistance,
    ]).height,
  );
};

/** Next fallback toward the root. */
export const chainLevelBelow = (
  localZ: number,
  dataLimit: number,
): number | undefined => {
  if (localZ <= 0) return undefined;
  if (localZ > dataLimit) return dataLimit;
  const steps = Math.floor((dataLimit - localZ) / CHAIN_SPACING) + 1;
  return Math.max(0, dataLimit - steps * CHAIN_SPACING);
};

/**
 * Integer offsets from the northwest corner use units of 2^-shift cells. Each
 * side spans segments units.
 */
type PatchRegion = Readonly<{
  x: number;
  y: number;
  shift: number;
}>;

/** End indices are exclusive. */
type CellInterval = Readonly<{
  firstColumn: number;
  endColumn: number;
  firstRow: number;
  endRow: number;
}>;

/** Keep fractional cell numerators exactly representable as f32. */
export const MAXIMUM_SHIFT = 24;

export const patchWindow = (
  patchTile: TileId,
  mapTile: TileId,
  edges: number,
): PatchRegion => {
  const shift = mapTile.z - patchTile.z;
  const scaleFactor = 2 ** shift;
  if (
    shift < 0 ||
    shift > MAXIMUM_SHIFT ||
    Math.floor(mapTile.x / scaleFactor) !== patchTile.x ||
    Math.floor(mapTile.y / scaleFactor) !== patchTile.y
  )
    throw new RangeError(
      "Tile lies outside the patch or exceeds its refinement depth",
    );
  return {
    x: (mapTile.x - patchTile.x * scaleFactor) * edges,
    y: (mapTile.y - patchTile.y * scaleFactor) * edges,
    shift,
  };
};

export const windowCells = (
  window: PatchRegion,
  edges: number,
): CellInterval => {
  const scaleFactor = 2 ** window.shift;
  return {
    firstColumn: Math.floor(window.x / scaleFactor),
    endColumn: Math.min(edges, Math.ceil((window.x + edges) / scaleFactor)),
    firstRow: Math.floor(window.y / scaleFactor),
    endRow: Math.min(edges, Math.ceil((window.y + edges) / scaleFactor)),
  };
};

/** Match the two pickable triangles on each cell's northwest-southeast diagonal. */
export const hasWindowTriangle = (patch: SurfacePatch, tile: TileId) => {
  const { segments, validHeights } = patch;
  if (!validHeights) return true;
  const cells = windowCells(patchWindow(patch.tile, tile, segments), segments);
  for (let row = cells.firstRow; row < cells.endRow; row++) {
    for (let col = cells.firstColumn; col < cells.endColumn; col++) {
      const nw = row * (segments + 1) + col;
      const sw = nw + segments + 1;
      if (
        validHeights[nw] &&
        validHeights[sw + 1] &&
        (validHeights[nw + 1] || validHeights[sw])
      )
        return true;
    }
  }
  return false;
};

/** Follow the mesh diagonal from northwest to southeast. */
const cellCoordinate = (
  coordinate: number,
  shift: number,
  segments: number,
) => {
  const scaleFactor = 2 ** shift;
  const gridCell = Math.min(Math.floor(coordinate / scaleFactor), segments - 1);
  return {
    cell: gridCell,
    fraction: (coordinate - gridCell * scaleFactor) / scaleFactor,
  };
};

/** Exaggerated height limits in meters, including zero for absent samples. */
export const windowHeightRange = (
  surfacePatch: SurfacePatch,
  mapTile: TileId,
): { readonly minimum: number; readonly maximum: number } => {
  const { segments: edges, heights, validHeights, exaggeration } = surfacePatch;
  const cells = windowCells(
    patchWindow(surfacePatch.tile, mapTile, edges),
    edges,
  );
  let lowerBound = Infinity;
  let upperBound = -Infinity;
  for (
    let currentRow = cells.firstRow;
    currentRow <= cells.endRow;
    currentRow += 1
  )
    for (let col = cells.firstColumn; col <= cells.endColumn; col += 1) {
      const itemIndex = currentRow * (edges + 1) + col;
      // A missing vertex is drawn at zero even with exaggeration. A
      // nonzero inferred height is drawn but excluded from measurement.
      if (validHeights?.[itemIndex] === 0 && heights[itemIndex] === 0) {
        lowerBound = Math.min(lowerBound, 0);
        upperBound = Math.max(upperBound, 0);
      }
      const elevation = exaggerateHeight(heights[itemIndex]!, exaggeration);
      lowerBound = Math.min(lowerBound, elevation);
      upperBound = Math.max(upperBound, elevation);
    }
  return { minimum: lowerBound, maximum: upperBound };
};

/** The interior has segments + 1 vertices per side. */
const patchPositions = (
  surfacePatch: SurfacePatch,
  window: PatchRegion,
): Float64Array => {
  const { segments: edges } = surfacePatch;
  const vertexPositions =
    surfacePatch.renderedPositions ?? surfacePatch.scenePositions;
  const side = edges + 3;
  const points = new Float64Array((edges + 1) ** 2 * 3);
  for (let rowIndex = 0; rowIndex <= edges; rowIndex += 1) {
    const row = cellCoordinate(window.y + rowIndex, window.shift, edges);
    for (let i = 0; i <= edges; i += 1) {
      const column = cellCoordinate(window.x + i, window.shift, edges);
      const u = column.fraction;
      const v = row.fraction;
      const upperLeft = (row.cell + 1) * side + column.cell + 1;
      const lowerRight = upperLeft + side + 1;
      const [middle, northwestWeight, middleWeight, southeastWeight] =
        u >= v
          ? [upperLeft + 1, 1 - u, u - v, v]
          : [upperLeft + side, 1 - v, v - u, u];
      const out = (rowIndex * (edges + 1) + i) * 3;
      for (let third = 0; third < 3; third += 1)
        points[out + third] =
          northwestWeight * vertexPositions[upperLeft * 3 + third]! +
          middleWeight * vertexPositions[middle * 3 + third]! +
          southeastWeight * vertexPositions[lowerRight * 3 + third]!;
    }
  }
  return points;
};

/** Scene axes for east, north and up at tile center. */
const tileBasis = (
  frameState: SceneFrame,
  mapTile: TileId,
): readonly [Vec3, Vec3, Vec3] => {
  const { west, east: eastEdge } = tileRectangle(mapTile);
  const lon = (west + eastEdge) / 2;
  const lat = mercatorYToLatitude((mapTile.y + 0.5) / 2 ** mapTile.z);
  const up = ecefDirectionToScene(frameState, geodeticNormal(lon, lat));
  const east = ecefDirectionToScene(frameState, [
    -Math.sin(lon),
    Math.cos(lon),
    0,
  ]);
  return [east, cross(up, east), up];
};

/** Include cap vertices and extend the box downward by the skirt length. */
export const windowBounds = (
  frameState: SceneFrame,
  surfacePatch: SurfacePatch,
  mapTile: TileId,
  skirtDepth: number,
): OrientedBox => {
  const { segments: edges } = surfacePatch;
  const window = patchWindow(surfacePatch.tile, mapTile, edges);
  const axes = tileBasis(frameState, mapTile);
  const surface = patchPositions(surfacePatch, window);
  const northCap = mapTile.y === 0;
  const southCap = mapTile.y === 2 ** mapTile.z - 1;
  let visible = surface;
  if (northCap || southCap) {
    const vertexPositions =
      surfacePatch.renderedPositions ?? surfacePatch.scenePositions;
    const side = edges + 3;
    const { firstColumn, endColumn } = windowCells(window, edges);
    const rows = [];
    if (northCap) rows.push(0);
    if (southCap) rows.push(side - 1);
    const count = endColumn - firstColumn + 1;
    visible = new Float64Array(surface.length + rows.length * count * 3);
    visible.set(surface);
    let output = surface.length;
    for (const currentRow of rows)
      for (let col = firstColumn; col <= endColumn; col += 1) {
        const k = (currentRow * side + col + 1) * 3;
        visible.set(vertexPositions.subarray(k, k + 3), output);
        output += 3;
      }
  }
  const rect = orientedBoxOfPoints(visible, axes);
  const up = axes[2];
  const halfSize = skirtDepth / 2;
  return {
    axes,
    center: [
      rect.center[0] - up[0] * halfSize,
      rect.center[1] - up[1] * halfSize,
      rect.center[2] - up[2] * halfSize,
    ],
    halfExtents: [
      rect.halfExtents[0],
      rect.halfExtents[1],
      rect.halfExtents[2] + halfSize,
    ],
  };
};

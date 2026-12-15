import { WGS84_B } from "../core/ellipsoid";
import { scenePoint, type ScenePoint } from "../core/frames";
import { sceneToGeodetic, sceneUp, type SceneFrame } from "../core/sceneFrame";
import type { Vec3 } from "../core/geometry";
import {
  boxIntersectsRay,
  orientedBoxOfPoints,
  type OrientedBox,
} from "../core/orientedBox";
import { triangleHit } from "../core/rayTriangle";
import {
  containsScenePixel,
  rayNearDepth,
  rayThroughCssPixel,
  type SceneCamera,
  type Ray,
} from "../core/sceneCamera";
import {
  isSurfaceClipped,
  type SurfaceClipLayout,
  type SurfaceClipRange,
} from "./surfaceClipping";
import { tileKey, type TileId } from "../core/webMercator";
import { dot } from "../core/vec3";
import { patchWindow, windowCells } from "./surfaceGround";
import type { SurfaceDraw } from "./surfaceMember";
import type { SurfacePatch } from "./surfacePatch";

export type SurfaceHit = {
  /** Tile under the pointer. */
  readonly tile: TileId;
  /** Grid supplying the triangle. */
  readonly patch: SurfacePatch;
  readonly scenePoint: ScenePoint;
  readonly drawnPoint: ScenePoint;
  readonly rayDepth: number;
};

type DrawHit = Pick<SurfaceDraw, "tile" | "patch" | "bounds">;

const pointAt = (positions: Float64Array, index: number): Vec3 => [
  positions[index * 3]!,
  positions[index * 3 + 1]!,
  positions[index * 3 + 2]!,
];

const rowsPerBand = 4;
const edgeTolerance = 1e-9;
const pickBands = new WeakMap<Float64Array, OrientedBox[]>();

const bandsForPatch = (patch: SurfacePatch): OrientedBox[] => {
  const positions = patch.renderedPositions ?? patch.scenePositions;
  const cached = pickBands.get(positions);
  if (cached) return cached;
  const bands: OrientedBox[] = [];
  const stride = patch.segments + 3;
  for (let row = 1; row <= patch.segments; row += rowsPerBand) {
    const last = Math.min(row + rowsPerBand, patch.segments + 1);
    // Each strip includes both rows bordering its outermost triangle cells.
    const vertices = positions.subarray(
      3 * (row * stride + 1),
      3 * (last * stride + patch.segments + 2),
    );
    bands.push(orientedBoxOfPoints(vertices, patch.surfaceBounds.axes));
  }
  pickBands.set(positions, bands);
  return bands;
};

const pickSurfaceRay = (
  ray: Ray,
  draws: Iterable<DrawHit>,
  minimumDepth: number,
  maximumDepth = Number.POSITIVE_INFINITY,
  clipping?: SurfaceClipLayout,
): SurfaceHit | undefined => {
  let nearest = maximumDepth;
  let chosen: DrawHit | undefined;
  let nearestHasData = false;
  let canonicalPoint: Vec3 | undefined;
  // Use the shader's window-relative UVs.
  let scaleFactor = 1;
  let window = { x: 0, y: 0 };
  const test = (
    patch: SurfacePatch,
    i: number,
    j: number,
    k: number,
    hasData: boolean,
    range: SurfaceClipRange | undefined,
  ) => {
    const drawn = patch.renderedPositions ?? patch.scenePositions;
    const hit = triangleHit(
      ray.origin,
      ray.direction,
      pointAt(drawn, i),
      pointAt(drawn, j),
      pointAt(drawn, k),
    );
    if (!hit || hit.depth < minimumDepth || hit.depth >= nearest) return false;
    const elementStride = patch.segments + 3;
    const uv = (axis: number, cursor: number) => {
      const at = (itemIndex: number) =>
        ((axis
          ? Math.floor(itemIndex / elementStride)
          : itemIndex % elementStride) -
          1) *
          scaleFactor -
        cursor;
      const first = at(i);
      return (
        (first + hit.u * (at(j) - first) + hit.v * (at(k) - first)) /
        patch.segments
      );
    };
    const u = uv(0, window.x);
    const v = uv(1, window.y);
    // Adjacent windows can round in opposite directions.
    if (
      u < -edgeTolerance ||
      u > 1 + edgeTolerance ||
      v < -edgeTolerance ||
      v > 1 + edgeTolerance
    )
      return false;
    nearest = hit.depth;
    nearestHasData =
      hasData &&
      !(
        clipping &&
        range &&
        isSurfaceClipped(clipping, range, Math.fround(u), Math.fround(v))
      );
    canonicalPoint = undefined;
    if (nearestHasData && patch.renderedPositions) {
      const a = pointAt(patch.scenePositions, i);
      const b = pointAt(patch.scenePositions, j);
      const c = pointAt(patch.scenePositions, k);
      const { u, v } = hit;
      canonicalPoint = [
        a[0] + u * (b[0] - a[0]) + v * (c[0] - a[0]),
        a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]),
        a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]),
      ];
    }
    return true;
  };
  for (const draw of draws) {
    const { patch: surfacePatch, tile: mapTile } = draw;
    if (!boxIntersectsRay(draw.bounds, ray, nearest)) continue;
    const edges = surfacePatch.segments;
    const stride = edges + 3;
    const interval = clipping?.ranges.get(tileKey(mapTile));
    const area = patchWindow(surfacePatch.tile, mapTile, edges);
    const cells = windowCells(area, edges);
    scaleFactor = 2 ** area.shift;
    window = area;
    // The outer ring covers seams and missing polar data. Only the interior
    // grid has ground samples. Match the diagonal used by the surface mapper.
    const bands = edges > rowsPerBand ? bandsForPatch(surfacePatch) : null;
    let hitTile = false;
    for (
      let currentRow = cells.firstRow + 1;
      currentRow <= cells.endRow;
      currentRow += 1
    ) {
      const band = Math.floor((currentRow - 1) / rowsPerBand);
      if (bands && !boxIntersectsRay(bands[band]!, ray, nearest)) {
        currentRow = Math.min(cells.endRow, (band + 1) * rowsPerBand);
        continue;
      }
      for (
        let column = cells.firstColumn + 1;
        column <= cells.endColumn;
        column += 1
      ) {
        const i = currentRow * stride + column;
        const mask = surfacePatch.validHeights;
        const gridCell = (currentRow - 1) * (edges + 1) + column - 1;
        const following = gridCell + edges + 1;
        const diagonal =
          !mask || Boolean(mask[gridCell] && mask[following + 1]);
        if (
          test(
            surfacePatch,
            i,
            i + 1,
            i + stride + 1,
            diagonal && (!mask || Boolean(mask[gridCell + 1])),
            interval,
          )
        )
          hitTile = true;
        if (
          test(
            surfacePatch,
            i,
            i + stride + 1,
            i + stride,
            diagonal && (!mask || Boolean(mask[following])),
            interval,
          )
        )
          hitTile = true;
      }
    }
    if (hitTile) chosen = draw;
  }
  // The rendered ellipsoid fills a no-data hole, but that fallback is not a
  // height sample. A removed footprint also cannot give a ground pick on
  // the other side of the globe.
  if (!chosen || !nearestHasData) return undefined;
  const [x, y, z] = ray.origin;
  const [dx, dy, dz] = ray.direction;
  const drawnPoint = scenePoint(
    x + dx * nearest,
    y + dy * nearest,
    z + dz * nearest,
  );
  return {
    tile: chosen.tile,
    patch: chosen.patch,
    rayDepth: nearest,
    scenePoint: canonicalPoint ? scenePoint(...canonicalPoint) : drawnPoint,
    drawnPoint,
  };
};

/** Pick the nearest ground triangle of the patches submitted for this camera. */
export const pickSurface = (
  camera: SceneCamera,
  draws: Iterable<DrawHit>,
  cssX: number,
  cssY: number,
  clipping?: SurfaceClipLayout,
): SurfaceHit | undefined => {
  if (!containsScenePixel(camera, cssX, cssY)) return undefined;
  const ray = rayThroughCssPixel(camera, cssX, cssY);
  return pickSurfaceRay(
    ray,
    draws,
    rayNearDepth(camera, ray),
    undefined,
    clipping,
  );
};

/** Vertical clearance uses the visible, exaggerated surface at the query's lon/lat. */
export const surfaceHeightAt = (
  frame: SceneFrame,
  point: Vec3,
  draws: readonly DrawHit[],
  clipping?: SurfaceClipLayout,
): number | undefined => {
  const up = sceneUp(frame, point);
  const direction: Vec3 = [-up[0], -up[1], -up[2]];
  const along = dot(point, up);
  let above = 0;
  for (const {
    bounds: { center: midpoint, axes, halfExtents },
  } of draws) {
    const support =
      dot(midpoint, up) -
      along +
      Math.abs(dot(axes[0], up)) * halfExtents[0] +
      Math.abs(dot(axes[1], up)) * halfExtents[1] +
      Math.abs(dot(axes[2], up)) * halfExtents[2];
    above = Math.max(above, support);
  }
  const offset = above + 1;
  const origin: Vec3 = [
    point[0] + offset * up[0],
    point[1] + offset * up[1],
    point[2] + offset * up[2],
  ];
  const limit = WGS84_B + sceneToGeodetic(frame, point).height + offset;
  const intersection = pickSurfaceRay(
    { origin, direction },
    draws,
    0,
    limit,
    clipping,
  );
  return intersection && sceneToGeodetic(frame, intersection.drawnPoint).height;
};

/**
 * Ring grouping uses @mapbox/vector-tile and MapLibre GL JS.
 * Clipping uses MapLibre GL JS 6.19.0 src/symbol/clip_line.ts.
 * @mapbox/vector-tile copyright (c) 2024, Mapbox.
 * MapLibre GL JS copyright (c) 2023, MapLibre contributors.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

import type { VectorTileLayer } from "./vectorTile";

/**
 * With y increasing downward, clockwise area is positive. Include the closing edge even
 * for open paths.
 */
export const signedArea = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
): number => {
  let doubleArea = 0;
  for (
    let position = firstItem, prior = stop - 1;
    position < stop;
    prior = position++
  )
    doubleArea +=
      coords[2 * prior]! * coords[2 * position + 1]! -
      coords[2 * position]! * coords[2 * prior + 1]!;
  return doubleArea / 2;
};

export const partArea = (mapLayer: VectorTileLayer, piece: number): number =>
  signedArea(
    mapLayer.coordinates,
    mapLayer.partPoints[piece]!,
    mapLayer.partPoints[piece + 1]!,
  );

/**
 * Group part indices by winding. Each group starts with its exterior. Retain a
 * degenerate ring only if it stands alone.
 */
export const classifyRings = (
  mapLayer: VectorTileLayer,
  mapFeature: number,
): number[][] => {
  const first = mapLayer.featureParts[mapFeature]!;
  const stop = mapLayer.featureParts[mapFeature + 1]!;
  if (stop - first <= 1) return stop > first ? [[first]] : [];
  const shapes: number[][] = [];
  let shape: number[] | undefined;
  let exteriorClockwise: boolean | undefined;
  for (let piece = first; piece < stop; piece++) {
    const area = partArea(mapLayer, piece);
    if (area === 0) continue;
    const clockwise = area > 0;
    exteriorClockwise ??= clockwise;
    if (clockwise === exteriorClockwise) {
      if (shape) shapes.push(shape);
      shape = [piece];
    } else shape?.push(piece);
  }
  if (shape) shapes.push(shape);
  return shapes;
};

export type ClippedLines = {
  readonly points: number[];
  /** The caller supplies the trailing sentinel. */
  readonly parts: number[];
};

const crossing = (
  edge: number,
  a: number,
  b: number,
  from: number,
  to: number,
) => Math.round(from + (to - from) * ((edge - a) / (b - a)));

/**
 * Round crossings to tile coordinates. Start a new part on each return to [x1, x2) by
 * [y1, y2).
 */
export const clipLine = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  localX1: number,
  localY1: number,
  localX2: number,
  localY2: number,
  output: ClippedLines,
): void => {
  let inPart = false;
  let previousX = 0;
  let previousY = 0;
  for (let position = firstItem; position < stop - 1; position++) {
    let ax = coords[2 * position]!;
    let ay = coords[2 * position + 1]!;
    let bx = coords[2 * position + 2]!;
    let by = coords[2 * position + 3]!;

    if (ax < localX1 && bx < localX1) continue;
    if (ax < localX1) {
      ay = crossing(localX1, ax, bx, ay, by);
      ax = localX1;
    } else if (bx < localX1) {
      by = crossing(localX1, ax, bx, ay, by);
      bx = localX1;
    }

    if (ay < localY1 && by < localY1) continue;
    if (ay < localY1) {
      ax = crossing(localY1, ay, by, ax, bx);
      ay = localY1;
    } else if (by < localY1) {
      bx = crossing(localY1, ay, by, ax, bx);
      by = localY1;
    }

    if (ax >= localX2 && bx >= localX2) continue;
    if (ax >= localX2) {
      ay = crossing(localX2, ax, bx, ay, by);
      ax = localX2;
    } else if (bx >= localX2) {
      by = crossing(localX2, ax, bx, ay, by);
      bx = localX2;
    }

    if (ay >= localY2 && by >= localY2) continue;
    if (ay >= localY2) {
      ax = crossing(localY2, ay, by, ax, bx);
      ay = localY2;
    } else if (by >= localY2) {
      bx = crossing(localY2, ay, by, ax, bx);
      by = localY2;
    }

    if (!inPart || ax !== previousX || ay !== previousY) {
      output.parts.push(output.points.length / 2);
      output.points.push(ax, ay);
      inPart = true;
    }
    output.points.push(bx, by);
    previousX = bx;
    previousY = by;
  }
};

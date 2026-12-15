/**
 * Based on MapLibre GL JS 6.19.0 src/util/find_pole_of_inaccessibility.ts
 * (mapbox/polylabel with a tinyqueue heap).
 * Copyright (c) 2023, MapLibre contributors.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

/** Half-open span of points in interleaved xy storage. */
export type Ring = Readonly<{
  coordinates: ArrayLike<number>;
  first: number;
  end: number;
}>;

type GridCell = Readonly<{
  x: number;
  y: number;
  halfSize: number;
  clearance: number;
  max: number;
}>;

const squared = (deltaX: number, deltaY: number) =>
  deltaX * deltaX + deltaY * deltaY;

const edgeDistanceSquared = (
  pixelX: number,
  pixelY: number,
  vx: number,
  vy: number,
  wx: number,
  wy: number,
) => {
  const lengthSquared = squared(wx - vx, wy - vy);
  if (lengthSquared === 0) return squared(vx - pixelX, vy - pixelY);
  const t =
    ((pixelX - vx) * (wx - vx) + (pixelY - vy) * (wy - vy)) / lengthSquared;
  if (t < 0) return squared(vx - pixelX, vy - pixelY);
  if (t > 1) return squared(wx - pixelX, wy - pixelY);
  const localX = (wx - vx) * t + vx;
  const localY = (wy - vy) * t + vy;
  return squared(localX - pixelX, localY - pixelY);
};

/** Distances outside the shape are negative. */
const polygonDistance = (
  localX: number,
  localY: number,
  contours: readonly Ring[],
) => {
  let inside = false;
  let lowerBound = Infinity;
  for (const { coordinates: coords, first, end: stop } of contours)
    for (
      let index = first, rowIndex = stop - 1;
      index < stop;
      rowIndex = index++
    ) {
      const ax = coords[2 * index]!;
      const ay = coords[2 * index + 1]!;
      const bx = coords[2 * rowIndex]!;
      const by = coords[2 * rowIndex + 1]!;
      if (
        ay > localY !== by > localY &&
        localX < ((bx - ax) * (localY - ay)) / (by - ay) + ax
      )
        inside = !inside;
      lowerBound = Math.min(
        lowerBound,
        edgeDistanceSquared(localX, localY, ax, ay, bx, by),
      );
    }
  return (inside ? 1 : -1) * Math.sqrt(lowerBound);
};

const gridCell = (
  localX: number,
  localY: number,
  halfSize: number,
  contours: readonly Ring[],
): GridCell => {
  const clearance = polygonDistance(localX, localY, contours);
  return {
    x: localX,
    y: localY,
    halfSize,
    clearance,
    max: clearance + halfSize * Math.SQRT2,
  };
};

const centroidCell = (rings: readonly Ring[]): GridCell => {
  const { coordinates: coords, first, end: stop } = rings[0]!;
  let area = 0;
  let localX = 0;
  let localY = 0;
  for (
    let index = first, rowIndex = stop - 1;
    index < stop;
    rowIndex = index++
  ) {
    const ax = coords[2 * index]!;
    const ay = coords[2 * index + 1]!;
    const bx = coords[2 * rowIndex]!;
    const by = coords[2 * rowIndex + 1]!;
    const f = ax * by - bx * ay;
    localX += (ax + bx) * f;
    localY += (ay + by) * f;
    area += f * 3;
  }
  return gridCell(localX / area, localY / area, 0, rings);
};

/** Tie breaks depend on tinyqueue's heap order. */
const makeQueue = () => {
  const payload: GridCell[] = [];
  const before = (a: GridCell, b: GridCell) => b.max - a.max;
  return {
    get length() {
      return payload.length;
    },
    push(item: GridCell) {
      payload.push(item);
      let position = payload.length - 1;
      while (position > 0) {
        const parent = (position - 1) >> 1;
        const active = payload[parent]!;
        if (before(item, active) >= 0) break;
        payload[position] = active;
        position = parent;
      }
      payload[position] = item;
    },
    pop(): GridCell {
      const top = payload[0]!;
      const bottom = payload.pop()!;
      if (payload.length > 0) {
        const half = payload.length >> 1;
        let position = 0;
        while (position < half) {
          let child = (position << 1) + 1;
          const right = child + 1;
          if (
            right < payload.length &&
            before(payload[right]!, payload[child]!) < 0
          )
            child = right;
          if (before(payload[child]!, bottom) >= 0) break;
          payload[position] = payload[child]!;
          position = child;
        }
        payload[position] = bottom;
      }
      return top;
    },
  };
};

/**
 * Approximate the point with greatest clearance from polygon edges. List the outer ring
 * before holes.
 */
export const poleOfInaccessibility = (
  contours: readonly Ring[],
  precision = 1,
): { x: number; y: number } => {
  const { coordinates: coords, first, end: stop } = contours[0]!;
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  for (let point = first; point < stop; point++) {
    const x = coords[2 * point]!;
    const y = coords[2 * point + 1]!;
    xMin = Math.min(xMin, x);
    yMin = Math.min(yMin, y);
    xMax = Math.max(xMax, x);
    yMax = Math.max(yMax, y);
  }
  const cellWidth = Math.min(xMax - xMin, yMax - yMin);
  let halfSize = cellWidth / 2;
  if (cellWidth === 0) return { x: xMin, y: yMin };
  const pending = makeQueue();
  for (let localX = xMin; localX < xMax; localX += cellWidth)
    for (let localY = yMin; localY < yMax; localY += cellWidth)
      pending.push(
        gridCell(localX + halfSize, localY + halfSize, halfSize, contours),
      );
  const centroid = centroidCell(contours);
  let bestMatch = centroid;
  while (pending.length) {
    const nextValue = pending.pop();
    if (nextValue.clearance > bestMatch.clearance || !bestMatch.clearance)
      bestMatch = nextValue;
    if (nextValue.max - bestMatch.clearance <= precision) continue;
    halfSize = nextValue.halfSize / 2;
    pending.push(
      gridCell(
        nextValue.x - halfSize,
        nextValue.y - halfSize,
        halfSize,
        contours,
      ),
    );
    pending.push(
      gridCell(
        nextValue.x + halfSize,
        nextValue.y - halfSize,
        halfSize,
        contours,
      ),
    );
    pending.push(
      gridCell(
        nextValue.x - halfSize,
        nextValue.y + halfSize,
        halfSize,
        contours,
      ),
    );
    pending.push(
      gridCell(
        nextValue.x + halfSize,
        nextValue.y + halfSize,
        halfSize,
        contours,
      ),
    );
  }
  if (
    centroid.clearance > 0 &&
    bestMatch.clearance - centroid.clearance <= precision
  )
    return { x: centroid.x, y: centroid.y };
  return { x: bestMatch.x, y: bestMatch.y };
};

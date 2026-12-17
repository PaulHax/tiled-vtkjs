import type { SurfacePatch } from "./surfacePatch";
import type { TileId } from "../core/webMercator";

// Both axes read the same samples. Prefer a bracketed interpolation over
// extending an open end, and blend equally supported estimates.
export const fillGrid = (heights: Float64Array, side: number) => {
  const values = new Float64Array(heights.length);
  const support = new Uint8Array(heights.length);
  const sweep = (start: number, stride: number) => {
    let left = -1;
    for (let right = 0; right <= side; right++) {
      if (right < side && !Number.isFinite(heights[start + right * stride]))
        continue;
      if (right === side && left < 0) return;
      const a = heights[start + (left < 0 ? right : left) * stride]!;
      const b = right === side ? a : heights[start + right * stride]!;
      const rank = left >= 0 && right < side ? 2 : 1;
      for (let i = left + 1; i < right; i++) {
        const k = start + i * stride;
        if (support[k]! > rank) continue;
        const value = a + ((b - a) * (i - left)) / (right - left);
        values[k] = support[k] === rank ? (values[k]! + value) / 2 : value;
        support[k] = rank;
      }
      left = right;
    }
  };
  // One seed populates a full row and column, so a second pass suffices.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < side; i++) sweep(i * side, 1);
    for (let i = 0; i < side; i++) sweep(i, side);
    let missing = false;
    for (let i = 0; i < heights.length; i++) {
      if (support[i]) heights[i] = values[i]!;
      else if (!Number.isFinite(heights[i])) missing = true;
    }
    if (!missing) break;
  }
};

/** Seed a display grid only from measured vertices on shared edges. */
export const adjacentHeights = (
  tile: TileId,
  neighbors: readonly SurfacePatch[],
) => {
  if (!neighbors.length) return;
  const n = neighbors[0]!.segments;
  const side = n + 1;
  const heights = new Float64Array(side * side).fill(NaN);
  for (const patch of neighbors) {
    if (patch.segments !== n) continue;
    const dx = (patch.tile.x - tile.x + 2 ** tile.z) % 2 ** tile.z;
    const dy = patch.tile.y - tile.y;
    const stride = dy ? 1 : side;
    const start = dy ? (dy > 0 ? n * side : 0) : dx === 1 ? n : 0;
    const other = dy ? n * side - start : n - start;
    for (let i = 0; i <= n; i++) {
      const index = other + i * stride;
      if (patch.validHeights?.[index] !== 0)
        heights[start + i * stride] = patch.heights[index]!;
    }
  }
  if (!heights.some(Number.isFinite)) return;
  fillGrid(heights, side);
  return heights;
};

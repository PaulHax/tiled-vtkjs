import { patchSampleHeight, type SurfacePatch } from "./surfacePatch";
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
  parent: SurfacePatch,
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
  const size = 2 ** tile.z;
  const sampleAt = (patch: SurfacePatch, x: number, y: number) =>
    patchSampleHeight(patch, (tile.x + x / n) / size, (tile.y + y / n) / size);
  // Avoid building a replacement mesh for sub-metre edge noise.
  if (
    !heights.some((h, i) => {
      if (!Number.isFinite(h)) return false;
      const sample = sampleAt(parent, i % side, Math.floor(i / side));
      return sample === undefined || Math.abs(sample - h) > 0.5;
    })
  )
    return;
  const validHeights = new Uint8Array(heights.length);
  const display = { ...parent, validHeights: undefined };
  const seeded = Uint8Array.from(heights, (h) => Number(Number.isFinite(h)));
  fillGrid(heights, side);
  // Preserve measured interiors with a quarter-tile transition. Where
  // measurements are missing, taper across the full width to meet the
  // display surface at the far edge without moving the discontinuity there.
  for (let y = 0; y <= n; y++)
    for (let x = 0; x <= n; x++) {
      const i = y * side + x;
      const measured = sampleAt(parent, x, y);
      const fallback = measured ?? sampleAt(display, x, y)!;
      const distance = Math.min(
        seeded[y * side] ? x : n,
        seeded[y * side + n] ? n - x : n,
        seeded[x] ? y : n,
        seeded[n * side + x] ? n - y : n,
      );
      const weight = Math.max(
        0,
        1 - ((measured === undefined ? 1 : 4) * distance) / n,
      );
      heights[i] = fallback + weight * (heights[i]! - fallback);
      validHeights[i] = Number(heights[i] === measured);
    }
  return { heights, validHeights };
};

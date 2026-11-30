import type { Vec3 } from "./geometry";
import { orientedBoxOfPoints } from "./orientedBox";
import type { SurfacePatch } from "./surfacePatch";
import { tileKey, tileParent, type TileId } from "./webMercator";

type Side = {
  readonly dx: number;
  readonly dy: number;
  readonly indexAt: (offset: number, stride: number) => number;
};

const west: Side = { dx: -1, dy: 0, indexAt: (t, s) => (t + 1) * s + 1 };
const east: Side = { dx: 1, dy: 0, indexAt: (t, s) => (t + 2) * s - 2 };
const north: Side = { dx: 0, dy: -1, indexAt: (t, s) => s + t + 1 };
const south: Side = { dx: 0, dy: 1, indexAt: (t, s) => (s - 2) * s + t + 1 };
const sidePairs = [
  [west, east],
  [east, west],
  [north, south],
  [south, north],
] as const;

type Sample = {
  readonly scene: Vec3;
  readonly drawn: Vec3;
  readonly valid: boolean;
  readonly sourceZoom: number;
};

const interpolate = (
  positions: Float64Array,
  first: number,
  last: number,
  fraction: number,
): Vec3 => {
  const axis = (index: number) => {
    const a = positions[first * 3 + index]!;
    return a + fraction * (positions[last * 3 + index]! - a);
  };
  return [axis(0), axis(1), axis(2)];
};

const validSample = (patch: SurfacePatch, vertex: number): boolean => {
  if (!patch.validHeights) return true;
  const stride = patch.segments + 3;
  const row = Math.floor(vertex / stride) - 1;
  const col = (vertex % stride) - 1;
  return patch.validHeights[row * (patch.segments + 1) + col] === 1;
};

const neighborTile = (tile: TileId, side: Side): TileId | undefined => {
  const width = 2 ** tile.z;
  const y = tile.y + side.dy;
  if (y < 0 || y >= width) return undefined;
  return { x: (tile.x + side.dx + width) % width, y, z: tile.z };
};

const atVertex = (patch: SurfacePatch, vertex: number): Sample => {
  const scene = patch.scenePositions;
  const drawn = patch.renderedPositions ?? scene;
  const i = vertex * 3;
  return {
    scene: [scene[i]!, scene[i + 1]!, scene[i + 2]!],
    drawn: [drawn[i]!, drawn[i + 1]!, drawn[i + 2]!],
    valid: validSample(patch, vertex),
    sourceZoom: patch.tile.z,
  };
};

const commonSample = (samples: readonly Sample[]): Sample => {
  const hasMeasured = samples.some((sample) => sample.valid);
  const scene: [number, number, number] = [0, 0, 0];
  const drawn: [number, number, number] = [0, 0, 0];
  let count = 0;
  for (const sample of samples) {
    if (hasMeasured && !sample.valid) continue;
    for (const axis of [0, 1, 2] as const) {
      scene[axis] += sample.scene[axis];
      drawn[axis] += sample.drawn[axis];
    }
    count += 1;
  }
  return {
    scene: [scene[0] / count, scene[1] / count, scene[2] / count],
    drawn: [drawn[0] / count, drawn[1] / count, drawn[2] / count],
    valid: hasMeasured,
    sourceZoom: samples[0]!.sourceZoom,
  };
};

const coarserNeighbor = (
  tile: TileId,
  side: Side,
  cut: ReadonlyMap<string, SurfacePatch>,
) => {
  const adjacent = neighborTile(tile, side);
  if (!adjacent) return undefined;
  for (
    let ancestor = tileParent(adjacent);
    ancestor;
    ancestor = tileParent(ancestor)
  ) {
    const neighbor = cut.get(tileKey(ancestor));
    if (neighbor) return neighbor;
  }
  return undefined;
};

const sampleCoarseEdge = (
  fine: SurfacePatch,
  coarse: SurfacePatch,
  side: Side,
  offset: number,
): Sample => {
  const along = side.dx === 0 ? "x" : "y";
  const ratio = 2 ** (coarse.tile.z - fine.tile.z);
  const coarsePosition =
    ((fine.tile[along] + offset / fine.segments) * ratio - coarse.tile[along]) *
    coarse.segments;
  const clamped = Math.min(coarse.segments, Math.max(0, coarsePosition));
  const low = Math.floor(clamped);
  const high = Math.ceil(clamped);
  const first = side.indexAt(low, coarse.segments + 3);
  const last = side.indexAt(high, coarse.segments + 3);
  return {
    scene: interpolate(coarse.scenePositions, first, last, clamped - low),
    drawn: interpolate(
      coarse.renderedPositions ?? coarse.scenePositions,
      first,
      last,
      clamped - low,
    ),
    valid: validSample(coarse, first) && validSample(coarse, last),
    sourceZoom: coarse.tile.z,
  };
};

const cornerKey = (x: number, y: number, width: number) => `${x % width}/${y}`;

const sameVertex = (patch: SurfacePatch, vertex: number, sample: Sample) => {
  if (sample.valid !== validSample(patch, vertex)) return false;
  const scene = patch.scenePositions;
  const drawn = patch.renderedPositions ?? scene;
  for (const axis of [0, 1, 2] as const) {
    const i = vertex * 3 + axis;
    if (
      Math.abs(scene[i]! - sample.scene[axis]) >= 1e-8 ||
      Math.abs(drawn[i]! - sample.drawn[axis]) >= 1e-8
    )
      return false;
  }
  return true;
};

const hasMatchingEdges = (
  patch: SurfacePatch,
  samples: ReadonlyMap<number, Sample>,
): boolean => {
  for (const [vertex, sample] of samples)
    if (!sameVertex(patch, vertex, sample)) return false;
  return true;
};

const matchesReleasedEdges = (
  previous: SurfacePatch,
  original: SurfacePatch,
  samples: ReadonlyMap<number, Sample>,
): boolean => {
  const n = original.segments;
  for (const [side] of sidePairs) {
    for (let offset = 0; offset <= n; offset += 1) {
      const vertex = side.indexAt(offset, n + 3);
      if (
        !samples.has(vertex) &&
        !sameVertex(previous, vertex, atVertex(original, vertex))
      )
        return false;
    }
  }
  return true;
};

const seamSources = new WeakMap<SurfacePatch, SurfacePatch>();

/** The resident patch whose vertices were adjusted for the presented cut. */
export const seamSource = (patch: SurfacePatch): SurfacePatch =>
  seamSources.get(patch) ?? patch;

const withStitchedEdges = (
  patch: SurfacePatch,
  samples: ReadonlyMap<number, Sample>,
  previous?: SurfacePatch,
): SurfacePatch => {
  if (hasMatchingEdges(patch, samples)) return patch;
  if (
    previous &&
    hasMatchingEdges(previous, samples) &&
    matchesReleasedEdges(previous, patch, samples)
  )
    return previous;
  const n = patch.segments;
  const stride = n + 3;
  const originalDrawn = patch.renderedPositions ?? patch.scenePositions;
  const scenePositions = patch.scenePositions.slice();
  const renderedPositions = originalDrawn.slice();
  const offsets = patch.offsets.slice();
  let validHeights = patch.validHeights?.slice();

  for (const [vertex, sample] of samples) {
    const row = Math.floor(vertex / stride);
    const col = vertex % stride;
    if (!sample.valid) validHeights ??= new Uint8Array((n + 1) ** 2).fill(1);
    if (validHeights)
      validHeights[(row - 1) * (n + 1) + col - 1] = Number(sample.valid);
    const rows = row === 1 ? [0, 1] : row === n + 1 ? [n + 1, n + 2] : [row];
    const cols = col === 1 ? [0, 1] : col === n + 1 ? [n + 1, n + 2] : [col];
    for (const r of rows) {
      for (const c of cols) {
        const moved = r * stride + c;
        // Cap vertices already meet at a single pole. Only move the skirt
        // and edge vertices that share the original tile latitude.
        if (patch.uvs[moved * 2 + 1] !== patch.uvs[vertex * 2 + 1]) continue;
        for (let axis = 0; axis < 3; axis += 1) {
          const to = moved * 3 + axis;
          const from = vertex * 3 + axis;
          scenePositions[to] =
            patch.scenePositions[to]! +
            (sample.scene[axis]! - patch.scenePositions[from]!);
          const next =
            originalDrawn[to]! + (sample.drawn[axis]! - originalDrawn[from]!);
          renderedPositions[to] = next;
          offsets[moved * 4 + axis] = next - patch.origin[axis]!;
        }
      }
    }
  }
  const interior = new Float64Array((n + 1) ** 2 * 3);
  for (let row = 1; row <= n + 1; row += 1) {
    const start = (row * stride + 1) * 3;
    interior.set(
      renderedPositions.subarray(start, start + (n + 1) * 3),
      (row - 1) * (n + 1) * 3,
    );
  }
  const stitched: SurfacePatch = {
    ...patch,
    scenePositions,
    renderedPositions,
    offsets,
    validHeights,
    bounds: orientedBoxOfPoints(renderedPositions, patch.bounds.axes),
    surfaceBounds: orientedBoxOfPoints(interior, patch.surfaceBounds.axes),
    occludee: undefined,
  };
  seamSources.set(stitched, seamSource(patch));
  return stitched;
};

type EdgeSamples = {
  readonly neighbor: SurfacePatch;
  readonly samples: readonly Sample[];
};

type PatchEdges = Map<SurfacePatch, Map<Side, EdgeSamples>>;

const stitchSurfaceSeams = (
  input: readonly SurfacePatch[],
  previous: ReadonlyMap<SurfacePatch, SurfacePatch> | undefined,
  previousEdges: PatchEdges,
  nextEdges: PatchEdges,
): ReadonlyMap<SurfacePatch, SurfacePatch> => {
  const edgeSamples = (
    patch: SurfacePatch,
    neighbor: SurfacePatch,
    side: Side,
    opposite: Side,
  ) => {
    const old = previousEdges.get(patch)?.get(side);
    let edge = old?.neighbor === neighbor ? old : undefined;
    if (!edge) {
      const n = patch.segments;
      const samples: Sample[] = [];
      if (patch.tile.z === neighbor.tile.z) {
        for (let offset = 1; offset < n; offset += 1) {
          samples.push(
            commonSample([
              atVertex(patch, side.indexAt(offset, n + 3)),
              atVertex(neighbor, opposite.indexAt(offset, n + 3)),
            ]),
          );
        }
      } else {
        for (let offset = 0; offset <= n; offset += 1)
          samples.push(sampleCoarseEdge(patch, neighbor, opposite, offset));
      }
      edge = { neighbor, samples };
    }
    let edges = nextEdges.get(patch);
    if (!edges) nextEdges.set(patch, (edges = new Map()));
    edges.set(side, edge);
    return edge.samples;
  };
  const groups = new Map<number, SurfacePatch[]>();
  for (const patch of input) {
    let group = groups.get(patch.tile.z);
    if (!group) groups.set(patch.tile.z, (group = []));
    group.push(patch);
  }
  const cut = new Map<string, SurfacePatch>();
  const revised = new Map<SurfacePatch, SurfacePatch>();
  for (const [zoom, patches] of [...groups].sort(([a], [b]) => a - b)) {
    const width = 2 ** zoom;
    const neighbors = new Map(
      patches.map((patch) => [tileKey(patch.tile), patch]),
    );
    const corners = new Map<string, Sample>();
    const equalCorners = new Map<string, Sample[]>();
    for (const patch of patches) {
      const { tile, segments: n } = patch;
      for (const row of [0, 1]) {
        for (const col of [0, 1]) {
          const key = cornerKey(tile.x + col, tile.y + row, width);
          const sample = atVertex(patch, (row * n + 1) * (n + 3) + col * n + 1);
          const existing = equalCorners.get(key);
          if (existing) existing.push(sample);
          else equalCorners.set(key, [sample]);
        }
      }
    }
    const boundaries = patches.map((patch) => {
      const samples = new Map<number, Sample>();
      const { tile, segments: n } = patch;
      for (const [side, opposite] of sidePairs) {
        const adjacent = neighborTile(tile, side);
        const equal = adjacent && neighbors.get(tileKey(adjacent));
        if (equal && equal !== patch && equal.segments === n) {
          const edge = edgeSamples(patch, equal, side, opposite);
          for (let offset = 1; offset < n; offset += 1)
            samples.set(side.indexAt(offset, n + 3), edge[offset - 1]!);
          continue;
        }
        const neighbor = coarserNeighbor(tile, side, cut);
        if (!neighbor) continue;
        const edge = edgeSamples(patch, neighbor, side, opposite);
        for (let offset = 0; offset <= n; offset += 1) {
          const sample = edge[offset]!;
          if (offset > 0 && offset < n) {
            samples.set(side.indexAt(offset, n + 3), sample);
            continue;
          }
          const endpoint = Number(offset === n);
          const x = tile.x + (side.dx === 0 ? endpoint : Number(side.dx > 0));
          const y = tile.y + (side.dy === 0 ? endpoint : Number(side.dy > 0));
          const key = cornerKey(x, y, width);
          const known = corners.get(key);
          if (!known || known.sourceZoom > sample.sourceZoom)
            corners.set(key, sample);
        }
      }
      return samples;
    });
    for (const [key, samples] of equalCorners) {
      if (samples.length > 1 && !corners.has(key))
        corners.set(key, commonSample(samples));
    }
    for (const [index, patch] of patches.entries()) {
      const samples = boundaries[index]!;
      const { tile, segments: n } = patch;
      for (const row of [0, 1]) {
        for (const col of [0, 1]) {
          const corner = corners.get(
            cornerKey(tile.x + col, tile.y + row, width),
          );
          if (corner)
            samples.set((row * n + 1) * (n + 3) + col * n + 1, corner);
        }
      }
      const next = withStitchedEdges(patch, samples, previous?.get(patch));
      cut.set(tileKey(tile), next);
      if (next !== patch) revised.set(patch, next);
    }
  }
  return revised;
};

/** Reconcile the draw cut from coarsest to finest, retaining unchanged edges. */
export const createSurfaceSeamStitcher = () => {
  let edges: PatchEdges = new Map();
  return (
    input: readonly SurfacePatch[],
    previous?: ReadonlyMap<SurfacePatch, SurfacePatch>,
  ) => {
    // Corner ownership follows the current cut. A side's interior samples
    // depend only on its patch and the exact adjacent patch (stitched if coarser).
    const nextEdges: PatchEdges = new Map();
    const stitched = stitchSurfaceSeams(input, previous, edges, nextEdges);
    edges = nextEdges;
    return stitched;
  };
};

/** Upload only the two outside rows and columns of a revised grid. */
export const packSurfaceSeam = (
  patch: SurfacePatch,
): Float32Array<ArrayBuffer> => {
  const stride = patch.segments + 3;
  const band = new Float32Array((8 * stride - 16) * 4);
  let next = 0;
  const pack = (row: number, column: number, length: number) => {
    const begin = (row * stride + column) * 4;
    band.set(patch.offsets.subarray(begin, begin + length * 4), next);
    next += length * 4;
  };
  for (const row of [0, 1, stride - 2, stride - 1]) pack(row, 0, stride);
  for (let row = 2; row < stride - 2; row += 1) {
    pack(row, 0, 2);
    pack(row, stride - 2, 2);
  }
  return band;
};

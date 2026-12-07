import {
  latitudeToMercatorY,
  MAX_MERCATOR_LATITUDE,
  tileKey,
  type TileId,
} from "../core/webMercator";

type Point = readonly [number, number];
type Edge = readonly [number, number, number, number];

/** Exterior and hole rings in [longitude, latitude] radians. */
export type SurfaceFootprint = {
  readonly rings: readonly (readonly Point[])[];
};

type Footprint = { readonly bounds: Edge; readonly edges: readonly Edge[] };
export type SurfaceClipRange = readonly [first: number, end: number];
export type SurfaceClipLayout = {
  readonly records: Float32Array<ArrayBuffer>;
  readonly ranges: ReadonlyMap<string, SurfaceClipRange>;
};

export const prepareFootprints = (
  footprints: readonly SurfaceFootprint[],
): readonly Footprint[] =>
  footprints.map(({ rings }) => {
    if (!rings.length)
      throw new RangeError("A terrain footprint needs an exterior ring");
    const edges: Edge[] = [];
    let anchor: number | undefined;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const ring of rings) {
      let previous = anchor;
      const points = ring.map(([longitude, latitude]): Point => {
        if (
          !Number.isFinite(longitude) ||
          !Number.isFinite(latitude) ||
          Math.abs(latitude) > MAX_MERCATOR_LATITUDE
        ) {
          throw new RangeError(
            "Terrain footprint coordinates are outside Web Mercator",
          );
        }
        const normalized = longitude / (2 * Math.PI) + 0.5;
        const worldX = normalized - Math.floor(normalized);
        // Unwrap each edge along the shorter longitude arc and align holes
        // with the exterior. A compact footprint can straddle the date line.
        const x =
          worldX + (previous === undefined ? 0 : Math.round(previous - worldX));
        previous = x;
        anchor ??= x;
        const y = latitudeToMercatorY(latitude);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        return [x, y];
      });
      const first = points[0];
      const last = points.at(-1);
      if (first && last && first[0] === last[0] && first[1] === last[1])
        points.pop();
      if (points.length < 3)
        throw new RangeError("A terrain ring needs three vertices");
      points.forEach(([x, y], index) => {
        const [nextX, nextY] = points[(index + 1) % points.length]!;
        edges.push([x, y, nextX, nextY]);
      });
    }
    if (maxX - minX >= 0.5)
      throw new RangeError(
        "A terrain footprint must span less than 180 degrees",
      );
    return { bounds: [minX, minY, maxX, maxY], edges };
  });

/** One record range per affected tile. Bounds reject unrelated polygons before testing edges. */
export const layoutSurfaceClips = (
  footprints: readonly Footprint[],
  tiles: readonly TileId[],
): SurfaceClipLayout => {
  const records: number[] = [];
  const ranges = new Map<string, SurfaceClipRange>();
  for (const tile of tiles) {
    const key = tileKey(tile);
    if (ranges.has(key)) continue;
    const world = 2 ** tile.z;
    const first = records.length / 4;
    for (const {
      bounds: [left, top, right, bottom],
      edges,
    } of footprints) {
      if (top * world > tile.y + 1 || bottom * world < tile.y) continue;
      const firstCopy = Math.ceil(tile.x / world - right);
      const lastCopy = Math.floor((tile.x + 1) / world - left);
      for (let copy = firstCopy; copy <= lastCopy; copy += 1) {
        const u = (x: number) => (x + copy) * world - tile.x;
        const v = (y: number) => y * world - tile.y;
        records.push(
          u(left),
          v(top),
          u(right),
          v(bottom),
          edges.length,
          0,
          0,
          0,
        );
        for (const [ax, ay, bx, by] of edges)
          records.push(u(ax), v(ay), u(bx), v(by));
      }
    }
    const end = records.length / 4;
    if (end > first) ranges.set(key, [first, end]);
  }
  return { records: new Float32Array(records), ranges };
};

/** Match the GPU's even-odd ring rule using the exact records it received. */
export const isSurfaceClipped = (
  layout: SurfaceClipLayout,
  range: SurfaceClipRange,
  u: number,
  v: number,
): boolean => {
  const records = layout.records;
  for (let base = range[0] * 4; base < range[1] * 4;) {
    const firstEdge = base + 8;
    const end = firstEdge + records[base + 4]! * 4;
    if (
      u >= records[base]! &&
      v >= records[base + 1]! &&
      u <= records[base + 2]! &&
      v <= records[base + 3]!
    ) {
      let inside = false;
      for (let edge = firstEdge; edge < end; edge += 4) {
        const ax = records[edge]!;
        const ay = records[edge + 1]!;
        const bx = records[edge + 2]!;
        const by = records[edge + 3]!;
        if (ay > v !== by > v && u < ax + ((v - ay) / (by - ay)) * (bx - ax)) {
          inside = !inside;
        }
      }
      if (inside) return true;
    }
    base = end;
  }
  return false;
};

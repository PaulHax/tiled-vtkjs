import type { OrientedBox } from "../../core/orientedBox";
import { dot, subtract } from "../../core/vec3";
import { tileKey, tileParent, type TileId } from "../../core/webMercator";
import type { SurfaceDraw } from "../surfaceMember";

// Four edges (west, east, north, south) and four corners (NW, NE, SW, SE).
// A zero slot leaves the skirt in place.
// The u32 patch offset limit allows up to 255 segments per side.
export const MASK_WORDS = 8;
export const BRIDGE_WORDS = 32 + 4 * MASK_WORDS;
const maskWord = (side: number, segment: number) =>
  32 + side * MASK_WORDS + (segment >>> 5);

type Vertex = { draw: number; x: number; y: number };

// Every bridge vertex is in one of its source boxes. Keep these conservative
// presentation bounds separate from the boxes used for traversal and picking.
const includeBox = (box: OrientedBox, other: OrientedBox): OrientedBox => {
  const delta = subtract(other.center, box.center);
  const extent = (i: number) => {
    const axis = box.axes[i]!;
    return Math.max(
      box.halfExtents[i]!,
      Math.abs(dot(delta, axis)) +
        Math.abs(dot(other.axes[0], axis)) * other.halfExtents[0] +
        Math.abs(dot(other.axes[1], axis)) * other.halfExtents[1] +
        Math.abs(dot(other.axes[2], axis)) * other.halfExtents[2],
    );
  };
  return { ...box, halfExtents: [extent(0), extent(1), extent(2)] };
};

const cornerKey = ({ x, y, z }: TileId, corner: number) => {
  const size = 2 ** z;
  return (
    ((x + (corner % 2)) % size) / size +
    "/" +
    (y + Math.floor(corner / 2)) / size
  );
};

/** Resolve only the cut actually submitted to the GPU. Every edge in a
 * quadtree partition is either fully covered by one peer or covered by
 * smaller edges, each of which finds this edge by ascending its neighbour. */
export function surfaceBridges(
  draws: readonly SurfaceDraw[],
  slots: Uint32Array,
  segments: number,
) {
  const byTile = new Map<string, number>();
  const corners = new Map<string, Vertex>();
  const bounds = draws.map((draw) => draw.bounds);
  const rows = draws.map(({ tile }, i) => {
    byTile.set(tileKey(tile), i);
    return new Uint32Array(BRIDGE_WORDS);
  });
  const first = (a: number, b: number) => {
    const u = draws[a]!,
      v = draws[b]!;
    return (
      u.tile.z - v.tile.z ||
      u.patch.tile.z - v.patch.tile.z ||
      u.tile.y - v.tile.y ||
      u.tile.x - v.tile.x
    );
  };
  const remember = (key: string, vertex: Vertex) => {
    const previous = corners.get(key);
    if (!previous || first(vertex.draw, previous.draw) < 0)
      corners.set(key, vertex);
  };
  for (const [i, { tile }] of draws.entries()) {
    const { z, x, y } = tile;
    const size = 2 ** z;
    const row = rows[i]!;
    for (let corner = 0; corner < 4; corner++) {
      remember(cornerKey(tile, corner), {
        draw: i,
        x: (corner % 2) * segments,
        y: Math.floor(corner / 2) * segments,
      });
    }
    for (let side = 0; side < 4; side++) {
      const vertical = side < 2;
      const step = side % 2 === 0 ? -1 : 1;
      let neighbour: TileId | undefined = {
        z,
        x: vertical ? (x + size + step) % size : x,
        y: vertical ? y : y + step,
      };
      if (neighbour.y < 0 || neighbour.y >= size) continue;
      while (neighbour) {
        const other = byTile.get(tileKey(neighbour));
        if (other !== undefined) {
          if (other === i || first(i, other) < 0) break;
          bounds[i] = includeBox(bounds[i]!, draws[other]!.bounds);
          const ratio = 2 ** (z - neighbour.z);
          const origin =
            ((vertical ? y : x) % ratio) * segments + Math.floor(ratio / 2);
          // Store the first sample and distance to the next jump. Even when
          // the entire window fits inside one segment, no shift is truncated.
          const start = Math.floor(origin / ratio);
          const begin = origin - Math.floor(ratio / 2);
          const end = begin + segments;
          // If the visible cut ends inside a coarse segment, extend the
          // exposed endpoint to the far vertex instead of leaving a wedge.
          const extendStart = start > Math.floor(begin / ratio);
          const extendEnd =
            Math.floor((origin + segments) / ratio) < Math.ceil(end / ratio);
          const next = ratio - (origin % ratio);
          row.set(
            [
              slots[other]! + 1,
              start,
              Math.min(next, segments + 1),
              Math.min(ratio, segments + 1) |
                (extendStart ? 0x10000 : 0) |
                (extendEnd ? 0x20000 : 0),
            ],
            side * 4,
          );
          // Only collapse coarse cells touched by a bridge. A partial cell
          // is covered to its far endpoint by the exposed fine ring.
          const owner = rows[other]!;
          const opposite = side ^ 1;
          owner[opposite * 4] = slots[other]! + 1;
          for (
            let k = Math.floor(begin / ratio);
            k < Math.ceil(end / ratio);
            k++
          ) {
            const word = maskWord(opposite, k);
            owner[word] = owner[word]! | (1 << (k & 31));
          }
          for (let end = 0; end <= 1; end++) {
            const corner = vertical ? side + 2 * end : 2 * (side - 2) + end;
            const along = Math.floor((origin + end * segments) / ratio);
            const across = step < 0 ? segments : 0;
            remember(cornerKey(tile, corner), {
              draw: other,
              x: vertical ? across : along,
              y: vertical ? along : across,
            });
          }
          break;
        }
        // A larger neighbour must still share this exact boundary.
        if ((vertical ? neighbour.x : neighbour.y) % 2 !== Number(step < 0))
          break;
        neighbour = tileParent(neighbour);
      }
    }
  }
  // All incident rings meet at one actual vertex, including T-junctions
  // whose endpoint falls inside a coarse segment.
  for (const [i, { tile }] of draws.entries()) {
    const row = rows[i]!;
    const joined = (side: number, end: number) => {
      const slot = row[side * 4];
      const k = end * (segments - 1);
      return slot === slots[i]! + 1
        ? row[maskWord(side, k)]! & (1 << (k & 31))
        : slot;
    };
    for (let corner = 0; corner < 4; corner++) {
      const east = corner % 2;
      const south = Math.floor(corner / 2);
      if (!joined(east, south) || !joined(2 + south, east)) continue;
      const { draw, x, y } = corners.get(cornerKey(tile, corner))!;
      if (
        draw !== i &&
        row[(corner % 2) * 4] !== slots[draw]! + 1 &&
        row[(2 + Math.floor(corner / 2)) * 4] !== slots[draw]! + 1
      )
        bounds[i] = includeBox(bounds[i]!, draws[draw]!.bounds);
      row.set([slots[draw]! + 1, x, y, 0], 16 + corner * 4);
    }
  }
  return { rows, bounds };
}

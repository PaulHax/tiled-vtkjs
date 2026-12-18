import type { Bounds, Vec3 } from "../../core/geometry";
import type { TilesetPageTile } from "./tilesetStages";

// Keep page identities, local buffers and worker results stable. Draws and
// picks read the same translated headers, including late and fading pages.
export const placePages = (
  tile: TilesetPageTile,
  offset: () => number,
): TilesetPageTile => {
  const move = (p: Vec3): [number, number, number] => [
    p[0],
    p[1],
    p[2] + offset(),
  ];
  const extent = (bounds: Bounds): Bounds => ({
    min: move(bounds.min),
    max: move(bounds.max),
  });
  const { mesh, splat, points } = tile;
  return {
    ...tile,
    mesh: mesh && {
      ...mesh,
      get origin() {
        return move(mesh.origin);
      },
      primitives: mesh.primitives.map((p) => ({
        ...p,
        get origin() {
          return p.origin && move(p.origin);
        },
        get bounds() {
          return extent(p.bounds);
        },
      })),
      pick: {
        ...mesh.pick,
        get origin() {
          return move(mesh.pick.origin);
        },
        get bounds() {
          return mesh.pick.bounds && extent(mesh.pick.bounds);
        },
        primitives: mesh.pick.primitives.map((p) => ({
          ...p,
          get origin() {
            return p.origin && move(p.origin);
          },
        })),
      },
    },
    splat: splat && {
      ...splat,
      get bounds() {
        return extent(splat.bounds);
      },
      pages: splat.pages.map((p) => ({
        ...p,
        get origin() {
          return move(p.origin);
        },
        get coverage() {
          return p.coverage && extent(p.coverage);
        },
      })),
    },
    points: points?.map((p) => ({
      ...p,
      data: {
        ...p.data,
        get origin() {
          return move(p.data.origin);
        },
      },
    })),
  };
};

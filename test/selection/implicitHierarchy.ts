import { materializeImplicitRoot } from "../../src/tiles3d/selection/implicitTileset";
import type { ParsedSubtree } from "../../src/tiles3d/subtree";
import type {
  TileContentRequest,
  TilesetTile,
} from "../../src/tiles3d/tilesetSource";

export type MaterializedHierarchy = {
  readonly root: TilesetTile;
  readonly tileById: ReadonlyMap<string, TilesetTile>;
  readonly subtreeRequestByTileId: ReadonlyMap<string, TileContentRequest>;
  readonly unknownRequestByTileId: ReadonlyMap<string, TileContentRequest>;
};

export const fixtureHierarchy = (
  authored: TilesetTile,
  subtrees: ReadonlyMap<string, ParsedSubtree> = new Map(),
  unavailable: (id: string) => boolean = () => false,
): MaterializedHierarchy => {
  const tileById = new Map<string, TilesetTile>();
  const subtreeRequestByTileId = new Map<string, TileContentRequest>();
  const unknownRequestByTileId = new Map<string, TileContentRequest>();
  const root = authored.implicitTiling
    ? materializeImplicitRoot(
        authored,
        authored.implicitTiling,
        subtrees,
        unavailable,
        (tile, { request, state }) => {
          if (state === "pending") unknownRequestByTileId.set(tile.id, request);
          if (state === "resident")
            subtreeRequestByTileId.set(tile.id, request);
        },
      )
    : authored;
  const collect = (tile: TilesetTile): void => {
    tileById.set(tile.id, tile);
    for (const child of tile.children) collect(child);
  };
  collect(root);
  return { root, tileById, subtreeRequestByTileId, unknownRequestByTileId };
};

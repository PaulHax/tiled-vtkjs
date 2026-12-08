import type { ParsedSubtree } from "../subtree";
import {
  packedTileReference,
  unpackTilesetRoot,
  type PackedTileset,
} from "../packedTileset";
import {
  TilesetUnsupportedError,
  type TileContentRequest,
  type TilesetImplicitTiling,
  type TilesetTile,
} from "../tilesetSource";
import {
  MAX_EXTERNAL_TILESET_DEPTH,
  MAX_OPEN_TILESET_TILES,
} from "../tilesetLimits";
import {
  implicitHierarchy,
  type MaterializedHierarchy,
} from "./implicitTileset";

export type DocumentOrigin = {
  readonly url: string;
  readonly depth: number;
  readonly ancestors: ReadonlySet<string>;
};

export type TilesetDocument = DocumentOrigin & {
  readonly packet: PackedTileset;
  readonly root: TilesetTile;
  hierarchy?: MaterializedHierarchy;
};

export type DocumentSubtree = TileContentRequest & {
  readonly document: TilesetDocument;
  readonly descriptor: TilesetImplicitTiling;
};

export const packedDocumentBytes = (packet: PackedTileset): number =>
  packet.nodes.buffer.byteLength;

const sourceIdentity = (url: string): string => {
  const document = new URL(url);
  document.hash = "";
  return document.href;
};

export const documentRootOrigin = (url: string): DocumentOrigin => ({
  url,
  depth: 0,
  ancestors: new Set([sourceIdentity(url)]),
});

export const externalOrigin = (
  parent: DocumentOrigin,
  url: string,
  path: string,
): DocumentOrigin => {
  const identity = sourceIdentity(url);
  if (parent.ancestors.has(identity))
    throw new TilesetUnsupportedError("external tileset cycle", path);
  if (parent.depth >= MAX_EXTERNAL_TILESET_DEPTH)
    throw new TilesetUnsupportedError(
      `external tileset depth above ${MAX_EXTERNAL_TILESET_DEPTH}`,
      path,
    );
  return {
    url,
    depth: parent.depth + 1,
    ancestors: new Set([...parent.ancestors, identity]),
  };
};

export const createTilesetDocuments = () => {
  const documents = new Map<string, TilesetDocument>();
  const packedOwners = new WeakMap<PackedTileset, TilesetDocument>();
  let implicitOwners = new WeakMap<TilesetTile, TilesetDocument>();
  let subtreeRequests = new Map<string, DocumentSubtree>();
  let openedTiles = 0;

  const owner = (tile: TilesetTile) => {
    const packed = packedTileReference(tile);
    return packed ? packedOwners.get(packed.packet) : implicitOwners.get(tile);
  };

  return {
    owner,
    root: (key: string) => {
      const document = documents.get(key);
      return document?.hierarchy?.root ?? document?.root;
    },
    validate(packet: PackedTileset, path: string) {
      if (openedTiles + packet.tileCount > MAX_OPEN_TILESET_TILES)
        return new TilesetUnsupportedError(
          `opened tile count above ${MAX_OPEN_TILESET_TILES}`,
          path,
        );
    },
    add(key: string, packet: PackedTileset, origin: DocumentOrigin) {
      const document = { ...origin, packet, root: unpackTilesetRoot(packet) };
      documents.set(key, document);
      packedOwners.set(packet, document);
      openedTiles += packet.tileCount;
    },
    drop(key: string) {
      const document = documents.get(key);
      if (!document) return;
      documents.delete(key);
      packedOwners.delete(document.packet);
      openedTiles -= document.packet.tileCount;
    },
    rebuild(
      subtrees: ReadonlyMap<string, ParsedSubtree>,
      unavailable: (id: string) => boolean,
    ) {
      implicitOwners = new WeakMap();
      subtreeRequests = new Map();
      for (const document of documents.values()) {
        const descriptor = document.root.implicitTiling;
        if (!descriptor) continue;
        const hierarchy = implicitHierarchy(
          document.root,
          subtrees,
          unavailable,
        );
        document.hierarchy = hierarchy;
        for (const tile of hierarchy.tileById.values())
          implicitOwners.set(tile, document);
        for (const request of hierarchy.unknownRequestByTileId.values())
          subtreeRequests.set(request.id, { ...request, document, descriptor });
      }
    },
    pendingSubtree: (tile: TilesetTile) =>
      owner(tile)?.hierarchy?.unknownRequestByTileId.get(tile.id),
    residentSubtree: (tile: TilesetTile) =>
      owner(tile)?.hierarchy?.subtreeRequestByTileId.get(tile.id),
    subtreeRequest: (key: string) => subtreeRequests.get(key),
  };
};

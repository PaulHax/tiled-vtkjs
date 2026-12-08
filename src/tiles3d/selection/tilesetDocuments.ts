import type { Attribution } from "../../core/attribution";
import { copyrightNames } from "../tilesetAttribution";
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
import { materializeImplicitRoot } from "./implicitTileset";

export type DocumentOrigin = {
  readonly url: string;
  readonly depth: number;
  readonly ancestors: ReadonlySet<string>;
  readonly attributions?: readonly Attribution[];
};

export type TilesetDocument = DocumentOrigin & {
  readonly packet: PackedTileset;
  readonly root: TilesetTile;
};

export type DocumentSubtree = TileContentRequest & {
  readonly document: TilesetDocument;
  readonly descriptor: TilesetImplicitTiling;
};

export const packedDocumentBytes = (packet: PackedTileset): number =>
  packet.nodes.buffer.byteLength +
  (packet.asset.copyright?.length ?? 0) * 2 +
  (packet.asset.attributions?.reduce(
    (total, { text, url }) =>
      total + (text.length + (url?.length ?? 0)) * 2 + 32,
    0,
  ) ?? 0);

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
    attributions: parent.attributions,
  };
};

export const createTilesetDocuments = () => {
  const documents = new Map<string, TilesetDocument>();
  const packedOwners = new WeakMap<PackedTileset, TilesetDocument>();
  let implicitTiles = new WeakMap<
    TilesetTile,
    {
      readonly owner: TilesetDocument;
      readonly pending?: TileContentRequest;
      readonly resident?: TileContentRequest;
    }
  >();
  let implicitRoots = new WeakMap<TilesetTile, TilesetTile>();
  let subtrees: ReadonlyMap<string, ParsedSubtree> = new Map();
  let unavailable = (_id: string): boolean => false;
  let subtreeRequests = new Map<string, DocumentSubtree>();
  let openedTiles = 0;

  const owner = (tile: TilesetTile) => {
    const packed = packedTileReference(tile);
    return packed
      ? packedOwners.get(packed.packet)
      : implicitTiles.get(tile)?.owner;
  };

  const materialize = (
    tile: TilesetTile,
    document: TilesetDocument,
  ): TilesetTile => {
    const descriptor = tile.implicitTiling;
    if (!descriptor) return tile;
    const known = implicitRoots.get(tile);
    if (known) return known;
    const root = materializeImplicitRoot(
      tile,
      descriptor,
      subtrees,
      unavailable,
      (child, { request, state }) => {
        const pending = state === "pending" ? request : undefined;
        const resident = state === "resident" ? request : undefined;
        implicitTiles.set(child, { owner: document, pending, resident });
        if (pending)
          subtreeRequests.set(pending.id, { ...pending, document, descriptor });
      },
    );
    implicitRoots.set(tile, root);
    return root;
  };

  return {
    owner,
    root: (key: string) => {
      const document = documents.get(key);
      return document && materialize(document.root, document);
    },
    children(tile: TilesetTile): readonly TilesetTile[] {
      const children = tile.children;
      const document = owner(tile);
      if (
        !document?.packet.implicitRoots ||
        !children.some((child) => child.implicitTiling)
      )
        return children;
      return children.map((child) => materialize(child, document));
    },
    validate(packet: PackedTileset, path: string) {
      if (openedTiles + packet.tileCount > MAX_OPEN_TILESET_TILES)
        return new TilesetUnsupportedError(
          `opened tile count above ${MAX_OPEN_TILESET_TILES}`,
          path,
        );
    },
    add(key: string, packet: PackedTileset, origin: DocumentOrigin) {
      const authored = packet.asset.attributions;
      const copyright = copyrightNames(packet.asset.copyright);
      const attributions =
        authored?.length || copyright.length
          ? [
              ...(origin.attributions ?? []),
              ...(authored ?? []),
              ...copyright.map((text) => ({ text })),
            ]
          : origin.attributions;
      const document = {
        ...origin,
        attributions,
        packet,
        root: unpackTilesetRoot(packet),
      };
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
      resident: ReadonlyMap<string, ParsedSubtree>,
      isUnavailable: (id: string) => boolean,
    ) {
      subtrees = resident;
      unavailable = isUnavailable;
      implicitTiles = new WeakMap();
      implicitRoots = new WeakMap();
      subtreeRequests = new Map();
    },
    pendingSubtree: (tile: TilesetTile) => implicitTiles.get(tile)?.pending,
    residentSubtree: (tile: TilesetTile) => implicitTiles.get(tile)?.resident,
    subtreeRequest: (key: string) => subtreeRequests.get(key),
  };
};

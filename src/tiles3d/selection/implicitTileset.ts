import { IDENTITY } from "../../core/mat4";
import type { TileContentRequest } from "../tilesetSource";
import {
  quadtreeMortonIndex,
  subtreeAvailable,
  subtreeTileIndex,
  type ParsedSubtree,
} from "../subtree";
import {
  substituteImplicitTemplate,
  type ImplicitTileAddress,
  type TileContentReference,
  type TilesetBoundingVolume,
  type TilesetImplicitTiling,
  type TilesetTile,
} from "../tilesetSource";

export type MaterializedHierarchy = {
  readonly root: TilesetTile;
  readonly tileById: ReadonlyMap<string, TilesetTile>;
  readonly subtreeRequestByTileId: ReadonlyMap<string, TileContentRequest>;
  readonly unknownRequestByTileId: ReadonlyMap<string, TileContentRequest>;
};

export const implicitTileId = (
  address: ImplicitTileAddress,
  rootId = "root",
): string => {
  if (address.level === 0) return rootId;
  const parts = [rootId];
  for (let bit = address.level - 1; bit >= 0; bit -= 1) {
    parts.push(String(((address.x >> bit) & 1) + 2 * ((address.y >> bit) & 1)));
  }
  return parts.join("/");
};

const childAddress = (
  parent: ImplicitTileAddress,
  quadrant: number,
): ImplicitTileAddress =>
  Object.freeze({
    level: parent.level + 1,
    x: parent.x * 2 + (quadrant & 1),
    y: parent.y * 2 + ((quadrant >> 1) & 1),
  });

const implicitRequest = (
  descriptor: TilesetImplicitTiling,
  address: ImplicitTileAddress,
  rootId: string,
): TileContentRequest =>
  Object.freeze({
    id: `${rootId}/@subtree/${address.level}/${address.x}/${address.y}`,
    url: substituteImplicitTemplate(descriptor.subtreeUriTemplate, address),
  });

const implicitContent = (
  descriptor: TilesetImplicitTiling,
  address: ImplicitTileAddress,
): TileContentReference =>
  Object.freeze({
    uri: substituteImplicitTemplate(descriptor.contentUriTemplate, address),
    path: "root.content.uri",
  });

export const explicitHierarchy = (root: TilesetTile): MaterializedHierarchy => {
  const tileById = new Map<string, TilesetTile>();
  const collect = (tile: TilesetTile): void => {
    tileById.set(tile.id, tile);
    for (const child of tile.children) collect(child);
  };
  collect(root);
  return {
    root,
    tileById,
    subtreeRequestByTileId: new Map(),
    unknownRequestByTileId: new Map(),
  };
};

export const implicitHierarchy = (
  documentRoot: TilesetTile,
  subtrees: ReadonlyMap<string, ParsedSubtree> | undefined,
  unavailable?: (id: string) => boolean,
): MaterializedHierarchy => {
  const descriptor = documentRoot.implicitTiling!;
  const tileById = new Map<string, TilesetTile>();
  const subtreeRequestByTileId = new Map<string, TileContentRequest>();
  const unknownRequestByTileId = new Map<string, TileContentRequest>();

  const proxy = (
    address: ImplicitTileAddress,
    boundingVolume: TilesetBoundingVolume,
    pending: boolean,
  ): TilesetTile => {
    const id = implicitTileId(address, documentRoot.id);
    if (pending)
      unknownRequestByTileId.set(
        id,
        implicitRequest(descriptor, address, documentRoot.id),
      );
    const tile = Object.freeze({
      id,
      geometricError: documentRoot.geometricError / 2 ** address.level,
      boundingVolume,
      transform: address.level === 0 ? documentRoot.transform : IDENTITY,
      worldTransform: documentRoot.worldTransform,
      refine: documentRoot.refine,
      contents: Object.freeze([]),
      viewerRequestVolume:
        address.level === 0 ? documentRoot.viewerRequestVolume : undefined,
      children: Object.freeze([]),
      implicitAddress: address,
    });
    tileById.set(id, tile);
    return tile;
  };

  const buildSubtree = (
    subtreeRoot: ImplicitTileAddress,
    fallbackBounds: TilesetBoundingVolume,
  ): TilesetTile => {
    const request = implicitRequest(descriptor, subtreeRoot, documentRoot.id);
    const parsed = subtrees?.get(request.id);
    if (!parsed)
      return proxy(subtreeRoot, fallbackBounds, !unavailable?.(request.id));

    const buildTile = (
      localLevel: number,
      localX: number,
      localY: number,
      address: ImplicitTileAddress,
    ): TilesetTile => {
      const tileIndex = subtreeTileIndex(localLevel, localX, localY);
      // parseSubtree gives every available tile its metadata bounds.
      const bounds = parsed.tileBoundingBoxes[tileIndex]!;
      const children: TilesetTile[] = [];
      if (address.level + 1 < descriptor.availableLevels) {
        if (localLevel + 1 < descriptor.subtreeLevels) {
          for (let quadrant = 0; quadrant < 4; quadrant += 1) {
            const childLocalX = localX * 2 + (quadrant & 1);
            const childLocalY = localY * 2 + ((quadrant >> 1) & 1);
            const childIndex = subtreeTileIndex(
              localLevel + 1,
              childLocalX,
              childLocalY,
            );
            if (!subtreeAvailable(parsed.tileAvailability, childIndex))
              continue;
            children.push(
              buildTile(
                localLevel + 1,
                childLocalX,
                childLocalY,
                childAddress(address, quadrant),
              ),
            );
          }
        } else {
          for (let quadrant = 0; quadrant < 4; quadrant += 1) {
            const childLocalX = localX * 2 + (quadrant & 1);
            const childLocalY = localY * 2 + ((quadrant >> 1) & 1);
            const childIndex = quadtreeMortonIndex(
              descriptor.subtreeLevels,
              childLocalX,
              childLocalY,
            );
            if (!subtreeAvailable(parsed.childSubtreeAvailability, childIndex))
              continue;
            const nextAddress = childAddress(address, quadrant);
            children.push(buildSubtree(nextAddress, bounds));
          }
        }
      }
      const content = subtreeAvailable(parsed.contentAvailability, tileIndex)
        ? implicitContent(descriptor, address)
        : undefined;
      const id = implicitTileId(address, documentRoot.id);
      const tile: TilesetTile = Object.freeze({
        id,
        geometricError: documentRoot.geometricError / 2 ** address.level,
        boundingVolume: bounds,
        transform: address.level === 0 ? documentRoot.transform : IDENTITY,
        worldTransform: documentRoot.worldTransform,
        refine: documentRoot.refine,
        contents: Object.freeze(content ? [content] : []),
        viewerRequestVolume:
          address.level === 0 ? documentRoot.viewerRequestVolume : undefined,
        children: Object.freeze(children),
        implicitAddress: address,
        ...(address.level === 0 ? { implicitTiling: descriptor } : {}),
      });
      subtreeRequestByTileId.set(id, request);
      tileById.set(id, tile);
      return tile;
    };

    return buildTile(0, 0, 0, subtreeRoot);
  };

  const rootAddress = Object.freeze({ level: 0, x: 0, y: 0 });
  return {
    root: buildSubtree(rootAddress, documentRoot.boundingVolume),
    tileById,
    subtreeRequestByTileId,
    unknownRequestByTileId,
  };
};

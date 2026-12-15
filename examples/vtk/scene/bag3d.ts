/**
 * Host-side reader for the published 3DBAG tileset.
 *
 * The source prunes the national index to the area being shown and
 * inlines the surviving external documents under their parent tiles.
 *
 * Pruning is what keeps that affordable. The whole country inlines to 13k
 * tiles behind 474 requests; one city needs a handful.
 */

import {
  createTilesetRequestPolicy,
  resolveTilesetRequestUrl,
  tilesetRequest,
} from "../../../src/tiles3d/requestPolicy";
import type { RequestTransportInit } from "../../../src/core/stream/requestPolicy";
import {
  parseTilesetDocument,
  readTilesetDocumentBytes,
  type TilesetFetch,
} from "../../../src/tiles3d/tilesetSource";

type RawTile = {
  readonly boundingVolume?: { readonly box?: readonly number[] };
  readonly content?: { readonly uri?: string };
  readonly children?: readonly RawTile[];
  readonly [key: string]: unknown;
};

type RawTileset = {
  readonly root?: RawTile;
  readonly [key: string]: unknown;
};

export type Bag3dTilesetOptions = {
  readonly endpoint: string;
  /** Center of the tile search in ECEF meters. */
  readonly center: readonly [number, number, number];
  readonly radiusMeters: number;
  /** Reports each external tileset as it lands, for a loading message. */
  readonly onExternalLoaded?: (loaded: number) => void;
};

const isExternalTileset = (uri: string | undefined): uri is string =>
  uri !== undefined && uri.toLowerCase().endsWith(".json");

/**
 * Conservative reject test. The half axes span the box, so their summed
 * lengths bound its extent from the centre without decomposing the basis.
 */
const withinRadius = (
  tile: RawTile,
  center: readonly [number, number, number],
  radiusMeters: number,
): boolean => {
  const box = tile.boundingVolume?.box;
  if (!Array.isArray(box) || box.length !== 12) return true;
  const distance = Math.hypot(
    box[0]! - center[0],
    box[1]! - center[1],
    box[2]! - center[2],
  );
  const extent =
    Math.hypot(box[3]!, box[4]!, box[5]!) +
    Math.hypot(box[6]!, box[7]!, box[8]!) +
    Math.hypot(box[9]!, box[10]!, box[11]!);
  return distance <= radiusMeters + extent;
};

const fetchJson = async (
  url: string,
  init: RequestTransportInit,
): Promise<RawTileset> => {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`3DBAG index: HTTP ${response.status}`);
  return parseTilesetDocument(
    await readTilesetDocumentBytes(response, init.signal),
  ) as RawTileset;
};

type ReadExternal = (uri: string) => Promise<RawTileset>;

/**
 * A pruned tile keeps its own content and whichever children survive. An
 * external reference is replaced by the root of the document it names, which
 * may in turn reference further externals, so resolution recurses.
 */
const resolveTile = async (
  tile: RawTile,
  options: Bag3dTilesetOptions,
  state: { loaded: number },
  readExternal: ReadExternal,
): Promise<RawTile> => {
  const uri = tile.content?.uri;
  if (isExternalTileset(uri)) {
    const document = await readExternal(uri);
    state.loaded += 1;
    options.onExternalLoaded?.(state.loaded);
    const { content: _external, ...withoutContent } = tile;
    const external = document.root;
    // The external root repeats its parent's bounds, so it becomes the
    // parent's child rather than replacing the parent's place in the tree.
    const children = external
      ? [...(tile.children ?? []), external]
      : (tile.children ?? []);
    return resolveChildren(
      { ...withoutContent, children },
      options,
      state,
      readExternal,
    );
  }
  return resolveChildren(tile, options, state, readExternal);
};

const resolveChildren = async (
  tile: RawTile,
  options: Bag3dTilesetOptions,
  state: { loaded: number },
  readExternal: ReadExternal,
): Promise<RawTile> => {
  const children = tile.children ?? [];
  if (children.length === 0) return tile;
  const kept = children.filter((child) =>
    withinRadius(child, options.center, options.radiusMeters),
  );
  const resolved = await Promise.all(
    kept.map((child) => resolveTile(child, options, state, readExternal)),
  );
  return { ...tile, children: resolved };
};

/**
 * A `TilesetFetch` the tiles3d member can be handed directly. It answers the
 * one `tileset.json` request the member makes with the resolved document, so
 * every content URL still resolves against the real 3DBAG endpoint.
 */
export const createBag3dTilesetFetch = (
  options: Bag3dTilesetOptions,
): TilesetFetch => {
  return async (url, init) => {
    const state = { loaded: 0 };
    const rootUrl = new URL("tileset.json", options.endpoint + "/").href;
    const policy = createTilesetRequestPolicy(rootUrl, {
      restrictContentToRoot: true,
    });
    const readExternal: ReadExternal = (uri) => {
      const href = resolveTilesetRequestUrl(policy, uri, url, "3DBAG index");
      const request = tilesetRequest(policy, href, init.signal);
      return fetchJson(request.url, { ...request.init, headers: init.headers });
    };
    const index = await fetchJson(url, init);
    const root = index.root;
    const resolved = root
      ? await resolveTile(root, options, state, readExternal)
      : undefined;
    return Response.json(resolved ? { ...index, root: resolved } : index);
  };
};

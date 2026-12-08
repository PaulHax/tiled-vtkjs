import { implicitRootAddress } from "./implicitCoordinates";
import { IDENTITY } from "../core/mat4";
import type { PlacedTileset } from "./selection/tilesetTree";
import type {
  TileContentReference,
  TilesetAsset,
  TilesetBoundingVolume,
  TilesetBox,
  TilesetImplicitTiling,
  TilesetRegion,
  TilesetSource,
  TilesetTile,
} from "./tilesetSource";

/** All array views share a single transferable buffer. */
export type PackedTileset = {
  readonly asset: TilesetAsset;
  readonly rootId: string;
  readonly tileCount: number;
  readonly nodes: Uint32Array<ArrayBuffer>;
  readonly contents: Uint32Array<ArrayBuffer>;
  readonly geometry: Float64Array<ArrayBuffer>;
  readonly strings: Uint8Array<ArrayBuffer>;
  readonly placed?: PlacedTileset;
  readonly implicitRoots?: Readonly<Record<number, TilesetImplicitTiling>>;
};

const enum NodeField {
  NextSubtree,
  Flags,
  GeometricError,
  Transform,
  WorldTransform,
  Volume,
  ViewerVolume,
  FirstContent,
  ContentCount,
  Stride,
}

const enum ContentField {
  UriOffset,
  UriBytes,
  Volume,
  Flags,
  Stride,
}

const enum Flags {
  Add = 1,
  LegacyUrl = 2,
  Multiple = 4,
}

const enum VolumeKind {
  Box,
  Sphere,
  Region,
}

const NONE = 0xffffffff;

export const packTileset = (
  source: TilesetSource,
  placed?: PlacedTileset,
): PackedTileset => {
  const tileCount = source.tileById.size;
  const nodes = new Uint32Array(tileCount * NodeField.Stride);
  let contentCount = 0;
  for (const tile of source.tileById.values())
    contentCount += tile.contents.length;
  const contents = new Uint32Array(contentCount * ContentField.Stride);
  const geometry: number[] = [];
  const matrices = new Map<readonly number[], number>([[IDENTITY, NONE]]);
  const strings: Uint8Array[] = [];
  const uris = new Map<string, readonly [offset: number, length: number]>();
  const encoder = new TextEncoder();
  let stringBytes = 0;
  let nextNode = 0;
  let nextContent = 0;

  const appendGeometry = (...values: number[]): number => {
    const offset = geometry.length;
    geometry.push(...values);
    return offset;
  };
  const matrix = (value: readonly number[]): number => {
    const existing = matrices.get(value);
    if (existing !== undefined) return existing;
    const offset = appendGeometry(...value);
    matrices.set(value, offset);
    return offset;
  };
  const volume = (value: TilesetBoundingVolume | undefined): number => {
    if (value === undefined) return NONE;
    if ("radius" in value) {
      return appendGeometry(VolumeKind.Sphere, ...value.center, value.radius);
    }
    if ("region" in value) {
      return appendGeometry(
        VolumeKind.Region,
        ...value.region,
        ...value.bounds.center,
        ...value.bounds.halfAxes,
      );
    }
    return appendGeometry(VolumeKind.Box, ...value.center, ...value.halfAxes);
  };
  const uri = (value: string): readonly [number, number] => {
    const existing = uris.get(value);
    if (existing) return existing;
    const bytes = encoder.encode(value);
    const span = [stringBytes, bytes.length] as const;
    strings.push(bytes);
    uris.set(value, span);
    stringBytes += bytes.length;
    return span;
  };
  const implicitRoots: Record<number, TilesetImplicitTiling> = {};
  const packTile = (tile: TilesetTile): void => {
    if (tile.implicitTiling) implicitRoots[nextNode] = tile.implicitTiling;
    const row = nextNode++ * NodeField.Stride;
    nodes[row + NodeField.Flags] = tile.refine === "add" ? Flags.Add : 0;
    nodes[row + NodeField.GeometricError] = appendGeometry(tile.geometricError);
    nodes[row + NodeField.Transform] = matrix(tile.transform);
    nodes[row + NodeField.WorldTransform] = matrix(tile.worldTransform);
    nodes[row + NodeField.Volume] = volume(tile.boundingVolume);
    nodes[row + NodeField.ViewerVolume] = volume(tile.viewerRequestVolume);
    nodes[row + NodeField.FirstContent] = nextContent;
    nodes[row + NodeField.ContentCount] = tile.contents.length;
    for (const content of tile.contents) {
      const slot = nextContent++ * ContentField.Stride;
      const [offset, size] = uri(content.uri);
      contents[slot + ContentField.UriOffset] = offset;
      contents[slot + ContentField.UriBytes] = size;
      contents[slot + ContentField.Volume] = volume(content.boundingVolume);
      contents[slot + ContentField.Flags] =
        (content.path.includes(".contents[") ? Flags.Multiple : 0) |
        (content.path.endsWith(".url") ? Flags.LegacyUrl : 0);
    }
    for (const child of tile.children) packTile(child);
    nodes[row + NodeField.NextSubtree] = nextNode;
  };
  packTile(source.root);

  const geometryBytes = geometry.length * Float64Array.BYTES_PER_ELEMENT;
  const buffer = new ArrayBuffer(
    geometryBytes +
      (placed?.byteLength ?? 0) +
      nodes.byteLength +
      contents.byteLength +
      stringBytes,
  );
  let offset = 0;
  const packedGeometry = new Float64Array(buffer, offset, geometry.length);
  packedGeometry.set(geometry);
  offset += geometryBytes;
  const packedPlaced =
    placed && new Float64Array(buffer, offset, placed.length);
  if (packedPlaced && placed) {
    packedPlaced.set(placed);
    offset += packedPlaced.byteLength;
  }
  const packedNodes = new Uint32Array(buffer, offset, nodes.length);
  packedNodes.set(nodes);
  offset += nodes.byteLength;
  const packedContents = new Uint32Array(buffer, offset, contents.length);
  packedContents.set(contents);
  offset += contents.byteLength;
  const packedStrings = new Uint8Array(buffer, offset);
  let stringOffset = 0;
  for (const bytes of strings) {
    packedStrings.set(bytes, stringOffset);
    stringOffset += bytes.length;
  }
  return {
    asset: source.asset,
    rootId: source.root.id,
    tileCount,
    nodes: packedNodes,
    contents: packedContents,
    geometry: packedGeometry,
    strings: packedStrings,
    ...(packedPlaced === undefined ? {} : { placed: packedPlaced }),
    ...(Object.keys(implicitRoots).length ? { implicitRoots } : {}),
  };
};

export type PackedTileReference = {
  readonly packet: PackedTileset;
  readonly index: number;
};

const references = new WeakMap<TilesetTile, PackedTileReference>();

export const packedTileReference = (
  tile: TilesetTile,
): PackedTileReference | undefined => references.get(tile);

export const unpackTilesetRoot = (packet: PackedTileset): TilesetTile => {
  const {
    nodes,
    geometry,
    contents: contentTable,
    strings,
    implicitRoots,
  } = packet;
  const decoder = new TextDecoder();
  const matrices = new Map<number, readonly number[]>([[NONE, IDENTITY]]);
  const matrix = (offset: number): readonly number[] => {
    const existing = matrices.get(offset);
    if (existing) return existing;
    const value = Object.freeze(
      Array.from(geometry.subarray(offset, offset + 16)),
    );
    matrices.set(offset, value);
    return value;
  };
  const center = (offset: number): TilesetBox["center"] =>
    Object.freeze([
      geometry[offset]!,
      geometry[offset + 1]!,
      geometry[offset + 2]!,
    ] as const);
  const box = (offset: number): TilesetBox =>
    Object.freeze({
      center: center(offset),
      halfAxes: Object.freeze(
        Array.from(geometry.subarray(offset + 3, offset + 12)),
      ) as unknown as TilesetBox["halfAxes"],
    });
  const volume = (offset: number): TilesetBoundingVolume => {
    switch (geometry[offset]) {
      case VolumeKind.Box:
        return box(offset + 1);
      case VolumeKind.Sphere:
        return Object.freeze({
          center: center(offset + 1),
          radius: geometry[offset + 4]!,
        });
      case VolumeKind.Region:
        return Object.freeze({
          region: Object.freeze(
            Array.from(geometry.subarray(offset + 1, offset + 7)),
          ) as unknown as TilesetRegion["region"],
          bounds: box(offset + 7),
        });
      default:
        throw new RangeError("invalid packed tileset volume");
    }
  };
  const tileAt = (index: number, id: string, path: string): TilesetTile => {
    const implicitTiling = implicitRoots?.[index];
    const row = index * NodeField.Stride;
    const nextSubtree = nodes[row + NodeField.NextSubtree]!;
    const viewer = nodes[row + NodeField.ViewerVolume]!;
    const firstContent = nodes[row + NodeField.FirstContent]!;
    const contentCount = nodes[row + NodeField.ContentCount]!;
    let children: readonly TilesetTile[] | undefined;
    let contents: readonly TileContentReference[] | undefined;
    const tile: TilesetTile = Object.freeze({
      id,
      geometricError: geometry[nodes[row + NodeField.GeometricError]!]!,
      boundingVolume: volume(nodes[row + NodeField.Volume]!),
      transform: matrix(nodes[row + NodeField.Transform]!),
      worldTransform: matrix(nodes[row + NodeField.WorldTransform]!),
      refine: nodes[row + NodeField.Flags] === Flags.Add ? "add" : "replace",
      ...(viewer === NONE ? {} : { viewerRequestVolume: volume(viewer) }),
      ...(implicitTiling
        ? {
            implicitTiling,
            implicitAddress: Object.freeze(
              implicitRootAddress(implicitTiling.subdivisionScheme),
            ),
          }
        : {}),
      get contents() {
        if (contents) return contents;
        const entries: TileContentReference[] = [];
        for (let slot = 0; slot < contentCount; slot += 1) {
          const contentRow = (slot + firstContent) * ContentField.Stride;
          const uriStart = contentTable[contentRow + ContentField.UriOffset]!;
          const uriBytes = contentTable[contentRow + ContentField.UriBytes]!;
          const bounds = contentTable[contentRow + ContentField.Volume]!;
          const flags = contentTable[contentRow + ContentField.Flags]!;
          const property =
            flags & Flags.Multiple ? ".contents[" + slot + "]" : ".content";
          entries.push(
            Object.freeze({
              uri: decoder.decode(
                strings.subarray(uriStart, uriStart + uriBytes),
              ),
              path:
                path + property + (flags & Flags.LegacyUrl ? ".url" : ".uri"),
              ...(bounds === NONE ? {} : { boundingVolume: volume(bounds) }),
            }),
          );
        }
        return (contents = Object.freeze(entries));
      },
      get children() {
        if (children) return children;
        const branch: TilesetTile[] = [];
        let child = index + 1;
        while (child < nextSubtree) {
          const slot = branch.length;
          branch.push(
            tileAt(child, id + "/" + slot, path + ".children[" + slot + "]"),
          );
          child = nodes[child * NodeField.Stride + NodeField.NextSubtree]!;
        }
        return (children = Object.freeze(branch));
      },
    });
    references.set(tile, { packet, index });
    return tile;
  };
  return tileAt(0, packet.rootId, "root");
};

import { IDENTITY } from "../../core/mat4";
import {
  addressDigit,
  branchFactor,
  childAddress,
  implicitRootAddress,
  subtreeLevelOffset,
  type ImplicitTileAddress,
} from "../implicitCoordinates";
import { regionBounds } from "../regionBounds";
import {
  subtreeAvailable,
  subtreeMetadataBox,
  type ParsedSubtree,
} from "../subtree";
import {
  substituteImplicitTemplate,
  type TileContentRequest,
  type TilesetBoundingVolume,
  type TilesetBox,
  type TilesetImplicitTiling,
  type TilesetRegion,
  type TilesetTile,
} from "../tilesetSource";

export const implicitTileId = (
  address: ImplicitTileAddress,
  rootId: string,
): string => {
  const parts = [rootId];
  for (let bit = address.level - 1; bit >= 0; bit--)
    parts.push(String(addressDigit(address, bit)));
  return parts.join("/");
};

export const implicitBounds = (
  root: TilesetBox | TilesetRegion,
  address: ImplicitTileAddress,
): TilesetBox | TilesetRegion => {
  if (address.level === 0) return root;
  const cells = 2 ** address.level;
  const { x, y, z } = address;
  if ("region" in root) {
    const [west, south, east, north, low, high] = root.region;
    const eastEnd = east < west ? east + 2 * Math.PI : east;
    const longitude = (eastEnd - west) / cells;
    const latitude = (north - south) / cells;
    const height = (high - low) / cells;
    const wrap = (lon: number): number =>
      lon > Math.PI ? lon - 2 * Math.PI : lon;
    const region = [
      wrap(west + x * longitude),
      south + y * latitude,
      wrap(west + (x + 1) * longitude),
      south + (y + 1) * latitude,
      z === undefined ? low : low + z * height,
      z === undefined ? high : low + (z + 1) * height,
    ] as const;
    return { region, bounds: regionBounds(region) };
  }

  const offset = [
    2 * (x / cells) - 1 + 1 / cells,
    2 * (y / cells) - 1 + 1 / cells,
    z === undefined ? 0 : 2 * (z / cells) - 1 + 1 / cells,
  ];
  const { center, halfAxes } = root;
  const component = (axis: number): number =>
    center[axis]! +
    halfAxes[axis]! * offset[0]! +
    halfAxes[axis + 3]! * offset[1]! +
    halfAxes[axis + 6]! * offset[2]!;
  return {
    center: [component(0), component(1), component(2)],
    halfAxes: [
      halfAxes[0] / cells,
      halfAxes[1] / cells,
      halfAxes[2] / cells,
      halfAxes[3] / cells,
      halfAxes[4] / cells,
      halfAxes[5] / cells,
      halfAxes[6] / (z === undefined ? 1 : cells),
      halfAxes[7] / (z === undefined ? 1 : cells),
      halfAxes[8] / (z === undefined ? 1 : cells),
    ],
  };
};

type TileSubtree = {
  readonly request: TileContentRequest;
  readonly state: "pending" | "unavailable" | "resident";
};

export const materializeImplicitRoot = (
  root: TilesetTile,
  descriptor: TilesetImplicitTiling,
  subtrees: ReadonlyMap<string, ParsedSubtree>,
  unavailable: (id: string) => boolean,
  observe: (tile: TilesetTile, subtree: TileSubtree) => void,
): TilesetTile => {
  const scheme = descriptor.subdivisionScheme;
  const arity = branchFactor(scheme);
  const zero = implicitRootAddress(scheme);
  const rootBounds = root.boundingVolume;
  if ("radius" in rootBounds)
    throw new RangeError("implicit roots require a box or region");

  const buildSubtree = (
    address: ImplicitTileAddress,
    fallbackBounds: TilesetBoundingVolume,
  ): TilesetTile => {
    const suffix = address.z === undefined ? "" : "/" + address.z;
    const request = {
      id:
        root.id +
        "/@subtree/" +
        address.level +
        "/" +
        address.x +
        "/" +
        address.y +
        suffix,
      url: substituteImplicitTemplate(descriptor.subtreeUriTemplate, address),
    };
    const parsed = subtrees.get(request.id);
    const state = parsed
      ? "resident"
      : unavailable(request.id)
        ? "unavailable"
        : "pending";
    const subtree = { request, state } as const;
    return buildTile(
      address,
      0,
      0,
      implicitTileId(address, root.id),
      subtree,
      parsed,
      fallbackBounds,
    );
  };

  const buildTile = (
    address: ImplicitTileAddress,
    localLevel: number,
    morton: number,
    id: string,
    subtree: TileSubtree,
    parsed: ParsedSubtree | undefined,
    fallbackBounds: TilesetBoundingVolume,
  ): TilesetTile => {
    const index = subtreeLevelOffset(scheme, localLevel) + morton;
    const metadata = parsed && subtreeMetadataBox(parsed, index);
    const boundingVolume = metadata ?? fallbackBounds;
    let children: readonly TilesetTile[] | undefined;
    const tile: TilesetTile = {
      id,
      geometricError: root.geometricError / 2 ** address.level,
      boundingVolume,
      transform: address.level === 0 ? root.transform : IDENTITY,
      worldTransform: root.worldTransform,
      refine: root.refine,
      contents: parsed
        ? descriptor.contentTemplates.flatMap(({ uri, path }, stream) =>
            subtreeAvailable(parsed.contentAvailability[stream]!, index)
              ? [{ uri: substituteImplicitTemplate(uri, address), path }]
              : [],
          )
        : [],
      ...(address.level === 0 && root.viewerRequestVolume
        ? { viewerRequestVolume: root.viewerRequestVolume }
        : {}),
      implicitAddress: address,
      get children() {
        if (children) return children;
        const found: TilesetTile[] = [];
        if (parsed && address.level + 1 < descriptor.availableLevels) {
          const nextLevel = localLevel + 1;
          const crossesSubtree = nextLevel === descriptor.subtreeLevels;
          const levelOffset = subtreeLevelOffset(scheme, nextLevel);
          for (let digit = 0; digit < arity; digit++) {
            const nextMorton = morton * arity + digit;
            const available = crossesSubtree
              ? subtreeAvailable(parsed.childSubtreeAvailability, nextMorton)
              : subtreeAvailable(
                  parsed.tileAvailability,
                  levelOffset + nextMorton,
                );
            if (!available) continue;
            const next = childAddress(address, digit);
            const bounds = implicitBounds(rootBounds, next);
            // The producer's tighter metadata boxes may extend beyond the uniform grid.
            found.push(
              crossesSubtree
                ? buildSubtree(next, metadata ?? bounds)
                : buildTile(
                    next,
                    nextLevel,
                    nextMorton,
                    id + "/" + digit,
                    subtree,
                    parsed,
                    bounds,
                  ),
            );
          }
        }
        return (children = found);
      },
    };
    observe(tile, subtree);
    return tile;
  };

  return buildSubtree(zero, rootBounds);
};

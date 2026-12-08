export type ImplicitSubdivisionScheme = "QUADTREE" | "OCTREE";

export type ImplicitTileAddress = {
  readonly level: number;
  readonly x: number;
  readonly y: number;
  readonly z?: number;
};

export const MAX_IMPLICIT_AVAILABLE_LEVELS = 54;

export const branchFactor = (scheme: ImplicitSubdivisionScheme): 4 | 8 =>
  scheme === "QUADTREE" ? 4 : 8;

export const maxSubtreeLevels = (scheme: ImplicitSubdivisionScheme): number =>
  scheme === "QUADTREE" ? 26 : 17;

export const implicitRootAddress = (
  scheme: ImplicitSubdivisionScheme,
): ImplicitTileAddress => ({
  level: 0,
  x: 0,
  y: 0,
  ...(scheme === "OCTREE" ? { z: 0 } : {}),
});

const bit = (coordinate: number, place: number): number =>
  Math.floor(coordinate / 2 ** place) % 2;

export const addressDigit = (
  { x, y, z }: ImplicitTileAddress,
  place: number,
): number => bit(x, place) + 2 * bit(y, place) + 4 * bit(z ?? 0, place);

export const childAddress = (
  { level, x, y, z }: ImplicitTileAddress,
  digit: number,
): ImplicitTileAddress => ({
  level: level + 1,
  x: x * 2 + (digit % 2),
  y: y * 2 + (Math.floor(digit / 2) % 2),
  ...(z === undefined ? {} : { z: z * 2 + Math.floor(digit / 4) }),
});

export const subtreeLevelOffset = (
  scheme: ImplicitSubdivisionScheme,
  level: number,
): number => {
  const arity = branchFactor(scheme);
  return (arity ** level - 1) / (arity - 1);
};

export const mortonIndex = (
  scheme: ImplicitSubdivisionScheme,
  address: ImplicitTileAddress,
): number => {
  const arity = branchFactor(scheme);
  let result = 0;
  for (let place = address.level - 1; place >= 0; place--)
    result = result * arity + addressDigit(address, place);
  return result;
};

export const subtreeTileIndex = (
  scheme: ImplicitSubdivisionScheme,
  address: ImplicitTileAddress,
): number =>
  subtreeLevelOffset(scheme, address.level) + mortonIndex(scheme, address);

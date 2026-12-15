export type PackedPosition = { readonly x: number; readonly y: number };

type AtlasShelf = { readonly y: number; readonly height: number; x: number };

const ATLAS_PADDING = 1;

/** Prefer the tightest vertical fit. */
export const createShelfPacker = (
  initialWidth: number,
  initialHeight: number,
) => {
  let atlasWidth = initialWidth;
  let atlasHeight = initialHeight;
  const shelves: AtlasShelf[] = [];
  let bottomEdge = 0;
  return {
    /** No result when all shelves lack room. */
    pack(w: number, h: number): PackedPosition | undefined {
      const allocatedWidth = w + ATLAS_PADDING;
      const allocatedHeight = h + ATLAS_PADDING;
      let bestShelf: AtlasShelf | undefined;
      for (const shelf of shelves)
        if (
          shelf.height >= allocatedHeight &&
          atlasWidth - shelf.x >= allocatedWidth &&
          (!bestShelf || shelf.height < bestShelf.height)
        )
          bestShelf = shelf;
      if (!bestShelf) {
        if (
          bottomEdge + allocatedHeight > atlasHeight ||
          allocatedWidth > atlasWidth
        )
          return undefined;
        bestShelf = { y: bottomEdge, height: allocatedHeight, x: 0 };
        shelves.push(bestShelf);
        bottomEdge += allocatedHeight;
      }
      const position = { x: bestShelf.x, y: bestShelf.y };
      bestShelf.x += allocatedWidth;
      return position;
    },
    /** Existing placements forbid shrinking the atlas. */
    resize(nextWidth: number, nextHeight: number) {
      atlasWidth = Math.max(atlasWidth, nextWidth);
      atlasHeight = Math.max(atlasHeight, nextHeight);
    },
  };
};

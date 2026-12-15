import type { Sprite, SpriteImage } from "../symbols/sprite";
import { createAtlasTexture } from "./atlasTexture";

/** Icon rectangle in atlas pixels. */
export type SpriteAtlasEntry = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  image: SpriteImage;
}>;

export type SpriteAtlasOptions = {
  readonly initialSize?: number;
  readonly maxSize?: number;
};

/** Leave a one-pixel gutter around each premultiplied RGBA sprite. */
export const createSpriteAtlas = (settings: SpriteAtlasOptions = {}) => {
  const {
    insert: addEntry,
    clear,
    ...atlas
  } = createAtlasTexture({
    format: "rgba8unorm",
    initialSize: settings.initialSize ?? 512,
    maxSize: settings.maxSize ?? 4096,
    label: "vector sprite atlas",
  });
  const items = new Map<string, SpriteAtlasEntry>();
  return {
    ...atlas,
    /** Pack unseen sprites in index order and return the IDs that did not fit. */
    add(spriteImage: Sprite): string[] {
      const { index: itemIndex, sheet: spriteSheet } = spriteImage;
      const overflow: string[] = [];
      for (const bitmap of itemIndex.values()) {
        if (items.has(bitmap.id)) continue;
        const { width, height } = bitmap;
        const location = addEntry(
          width,
          height,
          spriteSheet.pixels,
          spriteSheet.width,
          bitmap.x,
          bitmap.y,
        );
        if (!location) {
          overflow.push(bitmap.id);
          continue;
        }
        items.set(bitmap.id, { ...location, width, height, image: bitmap });
      }
      return overflow;
    },
    get: (identifier: string): SpriteAtlasEntry | undefined =>
      items.get(identifier),
    clear() {
      items.clear();
      clear();
    },
  };
};

export type SpriteAtlas = ReturnType<typeof createSpriteAtlas>;

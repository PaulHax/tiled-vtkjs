export class SpriteFormatError extends Error {
  override name = "SpriteFormatError";
}

/** Bounds in source pixels. */
export type SpriteImage = Readonly<{
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Number of source pixels in one CSS pixel. */
  pixelRatio: number;
  /** The distance field supplies the mask for tinting. */
  sdf: boolean;
}>;

export type SpriteIndex = ReadonlyMap<string, SpriteImage>;

/** Rows of premultiplied RGBA8 starting at the upper left. */
export type SpriteSheet = Readonly<{
  width: number;
  height: number;
  pixels: Uint8Array;
}>;

export type Sprite = Readonly<{
  index: SpriteIndex;
  sheet: SpriteSheet;
  pixelRatio: number;
}>;

const isRecord = (item: unknown): item is Record<string, unknown> =>
  typeof item === "object" && item !== null && !Array.isArray(item);

const nonNegativeInteger = (item: unknown) =>
  typeof item === "number" && Number.isInteger(item) && item >= 0;

export const parseSpriteIndex = (documentJson: unknown): SpriteIndex => {
  if (!isRecord(documentJson))
    throw new SpriteFormatError("Sprite index must be an object");
  const spritesById = new Map<string, SpriteImage>();
  for (const [identifier, entry] of Object.entries(documentJson)) {
    if (!isRecord(entry))
      throw new SpriteFormatError(
        "Sprite " + identifier + " must be an object",
      );
    const {
      x: pixelX,
      y: pixelY,
      width,
      height,
      pixelRatio: deviceScale = 1,
      sdf = false,
    } = entry;
    if (![pixelX, pixelY, width, height].every(nonNegativeInteger))
      throw new SpriteFormatError(
        "Sprite " +
          identifier +
          " needs integer coordinates and dimensions of zero or more",
      );
    if (
      typeof deviceScale !== "number" ||
      !Number.isFinite(deviceScale) ||
      deviceScale <= 0
    )
      throw new SpriteFormatError(
        "Sprite " + identifier + " needs a positive pixelRatio",
      );
    if (typeof sdf !== "boolean")
      throw new SpriteFormatError(
        "Sprite " + identifier + " needs a boolean sdf value",
      );
    spritesById.set(identifier, {
      id: identifier,
      x: pixelX as number,
      y: pixelY as number,
      width: width as number,
      height: height as number,
      pixelRatio: deviceScale,
      sdf,
    });
  }
  return spritesById;
};

export const checkSpriteBounds = (
  spritesById: SpriteIndex,
  sheetWidth: number,
  sheetHeight: number,
) => {
  for (const image of spritesById.values())
    if (
      image.x + image.width > sheetWidth ||
      image.y + image.height > sheetHeight
    )
      throw new SpriteFormatError(
        `Sprite ${image.id} falls outside the ${sheetWidth} by ${sheetHeight} sheet`,
      );
};

/** Request the @2x variant for densities above 1. */
export const spriteUrls = (spriteImage: string, deviceScale: number) => {
  const url = new URL(spriteImage);
  const base = url.pathname + (deviceScale > 1 ? "@2x" : "");
  const withExtension = (extension: string) => {
    const nextValue = new URL(url);
    nextValue.pathname = base + extension;
    return nextValue.href;
  };
  return { index: withExtension(".json"), image: withExtension(".png") };
};

/** Multiply color by alpha in the original RGBA8 array. */
export const premultiplyRgba = (pixelData: Uint8Array) => {
  for (let cursor = 0; cursor < pixelData.length; cursor += 4) {
    const alpha = pixelData[cursor + 3]!;
    if (alpha === 255) continue;
    pixelData[cursor] = Math.round((pixelData[cursor]! * alpha) / 255);
    pixelData[cursor + 1] = Math.round((pixelData[cursor + 1]! * alpha) / 255);
    pixelData[cursor + 2] = Math.round((pixelData[cursor + 2]! * alpha) / 255);
  }
  return pixelData;
};

export const decodeSpriteImage = async (blob: Blob): Promise<SpriteSheet> => {
  const imageBitmap = await createImageBitmap(blob, {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  try {
    const { width, height } = imageBitmap;
    const ctx = new OffscreenCanvas(width, height).getContext("2d", {
      willReadFrequently: true,
    });
    if (!ctx) throw new Error("Cannot decode sprite without a 2D context");
    ctx.drawImage(imageBitmap, 0, 0);
    const { data: payload } = ctx.getImageData(0, 0, width, height);
    return {
      width,
      height,
      pixels: premultiplyRgba(
        new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
      ),
    };
  } finally {
    imageBitmap.close();
  }
};

export type LoadSpriteOptions = Readonly<{
  url: string;
  /** Use high-density sprites above 1x. */
  pixelRatio: number;
  fetch: (
    resourceUrl: string,
    init: { readonly signal?: AbortSignal },
  ) => Promise<Response>;
  decode?: (blob: Blob) => Promise<SpriteSheet>;
  signal?: AbortSignal;
}>;

export const loadSprite = async (
  settings: LoadSpriteOptions,
): Promise<Sprite> => {
  const { fetch, signal: abortSignal, decode = decodeSpriteImage } = settings;
  const deviceScale = settings.pixelRatio > 1 ? 2 : 1;
  const urls = spriteUrls(settings.url, deviceScale);
  const get = async (resourceUrl: string) => {
    const reply = await fetch(resourceUrl, { signal: abortSignal });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw new Error("Sprite fetch returned status " + reply.status);
    }
    return reply;
  };
  const [indexResponse, imageResponse] = await Promise.all([
    get(urls.index),
    get(urls.image),
  ]);
  const spritesById = parseSpriteIndex(await indexResponse.json());
  const spriteSheet = await decode(await imageResponse.blob());
  checkSpriteBounds(spritesById, spriteSheet.width, spriteSheet.height);
  return { index: spritesById, sheet: spriteSheet, pixelRatio: deviceScale };
};

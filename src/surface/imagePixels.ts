/** Decode a square tile without applying an image profile or flipping its rows. */
export const readRgbaTile = async (
  blob: Blob,
  size: number,
): Promise<Uint8ClampedArray> => {
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  try {
    if (bitmap.width !== size || bitmap.height !== size) {
      throw new Error(
        `Tile is ${bitmap.width} x ${bitmap.height}, expected ${size} x ${size}`,
      );
    }
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Tile decode requires a 2D canvas");
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, size, size).data;
  } finally {
    bitmap.close();
  }
};

import { createShelfPacker, type PackedPosition } from "../symbols/shelfPacker";

export type AtlasTextureOptions = Readonly<{
  format: "r8unorm" | "rgba8unorm";
  /** Starting side length in texels, a power of two. */
  initialSize: number;
  /** Side length limit. */
  maxSize: number;
  label: string;
}>;

/** CPU copy in row order. */
export type AtlasImage = Readonly<{
  size: number;
  bytesPerTexel: number;
  data: Uint8Array;
}>;

/** Upload changes from a square CPU atlas as needed. */
export const createAtlasTexture = (settings: AtlasTextureOptions) => {
  const { format, maxSize, label: caption } = settings;
  const texelBytes = format === "r8unorm" ? 1 : 4;
  let size = settings.initialSize;
  let payload = new Uint8Array(size * size * texelBytes);
  let atlasPacker = createShelfPacker(size, size);
  let imageTexture: GPUTexture | undefined;
  let gpuDevice: GPUDevice | undefined;
  // The dirty rectangle excludes its upper bounds. An empty x interval means clean.
  let texelX0 = 0;
  let texelY0 = 0;
  let texelX1 = 0;
  let texelY1 = 0;

  const expand = () => {
    const nextSize = Math.min(maxSize, size * 2);
    const largerImage = new Uint8Array(nextSize * nextSize * texelBytes);
    const gridRow = size * texelBytes;
    for (let texelY = 0; texelY < size; texelY++)
      largerImage.set(
        payload.subarray(texelY * gridRow, (texelY + 1) * gridRow),
        texelY * nextSize * texelBytes,
      );
    size = nextSize;
    payload = largerImage;
    atlasPacker.resize(size, size);
  };

  const releaseTexture = () => {
    imageTexture?.destroy();
    imageTexture = undefined;
    gpuDevice = undefined;
  };

  return {
    insert(
      pixelWidth: number,
      pixelHeight: number,
      inputSource: Uint8Array,
      sourceStride = pixelWidth,
      sourceX = 0,
      sourceY = 0,
    ): PackedPosition | undefined {
      let location = atlasPacker.pack(pixelWidth, pixelHeight);
      while (!location && size < maxSize) {
        expand();
        location = atlasPacker.pack(pixelWidth, pixelHeight);
      }
      if (!location) return undefined;
      const rowBytes = pixelWidth * texelBytes;
      for (let gridRow = 0; gridRow < pixelHeight; gridRow++) {
        const from =
          ((sourceY + gridRow) * sourceStride + sourceX) * texelBytes;
        payload.set(
          inputSource.subarray(from, from + rowBytes),
          ((location.y + gridRow) * size + location.x) * texelBytes,
        );
      }
      if (texelX0 >= texelX1) {
        texelX0 = location.x;
        texelY0 = location.y;
        texelX1 = location.x + pixelWidth;
        texelY1 = location.y + pixelHeight;
      } else {
        texelX0 = Math.min(texelX0, location.x);
        texelY0 = Math.min(texelY0, location.y);
        texelX1 = Math.max(texelX1, location.x + pixelWidth);
        texelY1 = Math.max(texelY1, location.y + pixelHeight);
      }
      return location;
    },
    /** Restore the original dimensions and discard prior coordinates. */
    clear() {
      size = settings.initialSize;
      payload = new Uint8Array(size * size * texelBytes);
      atlasPacker = createShelfPacker(size, size);
      texelX0 = texelY0 = 0;
      texelX1 = texelY1 = size;
    },
    size: () => size,
    image: (): AtlasImage => ({
      size,
      bytesPerTexel: texelBytes,
      data: payload,
    }),
    /** Queue writes during upload. */
    upload(destination: GPUDevice): GPUTexture {
      let dirtyRegion: readonly [number, number, number, number] | undefined =
        texelX0 < texelX1 ? [texelX0, texelY0, texelX1, texelY1] : undefined;
      if (
        destination !== gpuDevice ||
        !imageTexture ||
        imageTexture.width !== size
      ) {
        releaseTexture();
        gpuDevice = destination;
        imageTexture = destination.createTexture({
          label: caption,
          size: [size, size],
          format,
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.COPY_SRC,
        });
        dirtyRegion = [0, 0, size, size];
      }
      if (dirtyRegion) {
        const [left, top, right, bottom] = dirtyRegion;
        destination.queue.writeTexture(
          { texture: imageTexture, origin: [left, top] },
          payload as Uint8Array<ArrayBuffer>,
          {
            offset: (top * size + left) * texelBytes,
            bytesPerRow: size * texelBytes,
          },
          [right - left, bottom - top],
        );
      }
      texelX0 = texelX1 = texelY0 = texelY1 = 0;
      return imageTexture;
    },
    /** Request a full copy on the next upload. */
    release: releaseTexture,
    residentBytes: () => (imageTexture ? size * size * texelBytes : 0),
  };
};

export type AtlasTexture = ReturnType<typeof createAtlasTexture>;

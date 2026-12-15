import type { DecodedTexture, SerializableSampler } from "../decode/types";
import {
  encodeRasterMipmaps,
  rasterMipCount,
  rasterTileBytes,
} from "../../webgpu/rasterMipmaps";

export type MeshTexturePage = {
  readonly texture: GPUTexture;
  readonly sampler: GPUSampler;
};

export type MeshTextureSlot = {
  readonly page: MeshTexturePage;
  readonly layer: number;
};

type Page = MeshTexturePage & {
  readonly free: number[];
  readonly bytes: number;
  size: number;
};

// Device limits may further restrict the request.
const MAX_ANISOTROPY = 4;

const samplerFor = (sampler: SerializableSampler): GPUSamplerDescriptor => {
  const address = (wrap: number) =>
    wrap === 10497
      ? "repeat"
      : wrap === 33648
        ? "mirror-repeat"
        : "clamp-to-edge";
  const magnification = sampler.magFilter === 9728 ? "nearest" : "linear";
  const minification = [9728, 9984, 9986].includes(sampler.minFilter)
    ? "nearest"
    : "linear";
  const mipFilter = [9986, 9987].includes(sampler.minFilter)
    ? "linear"
    : "nearest";
  return {
    addressModeU: address(sampler.wrapS),
    addressModeV: address(sampler.wrapT),
    magFilter: magnification,
    minFilter: minification,
    lodMaxClamp: sampler.minFilter < 9984 ? 0 : undefined,
    mipmapFilter: mipFilter,
    // All filters must be linear for anisotropy.
    maxAnisotropy:
      magnification === "linear" &&
      minification === "linear" &&
      mipFilter === "linear"
        ? MAX_ANISOTROPY
        : 1,
  };
};

const formats: Record<string, GPUTextureFormat> = {
  "astc-4x4": "astc-4x4-unorm",
  bc7: "bc7-rgba-unorm",
  "etc2-rgba8": "etc2-rgba8unorm",
  "s3tc-dxt5": "bc3-rgba-unorm",
};

export const meshTextureBytes = (source: DecodedTexture) =>
  source.kind === "compressed"
    ? source.levels.reduce((sum, level) => sum + level.data.byteLength, 0)
    : rasterTileBytes(source.width, source.height);

export const createMeshTexturePages = (device: GPUDevice) => {
  const buckets = new Map<string, Page[]>();
  const bindings = new Map<
    DecodedTexture,
    { slot: MeshTextureSlot; release: () => void; count: number }
  >();
  let allocatedBytes = 0;
  let encoder: GPUCommandEncoder | undefined;

  return {
    acquire(source: DecodedTexture): MeshTextureSlot {
      const cached = bindings.get(source);
      if (cached) {
        cached.count += 1;
        return cached.slot;
      }
      let format: GPUTextureFormat = "rgba8unorm";
      if (source.kind === "compressed") format = formats[source.format]!;
      const { width, height } = source;
      const mipLevelCount =
        source.kind === "compressed"
          ? source.levels.length
          : rasterMipCount(Math.max(width, height));
      const key = JSON.stringify([
        format,
        width,
        height,
        mipLevelCount,
        samplerFor(source.sampler),
      ]);
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = []));
      let page = bucket.find(({ free }) => free.length > 0);
      if (!page) {
        const inClass = (n: number) => Number.isInteger(Math.log2(n));
        const slices = Math.min(
          device.limits.maxTextureArrayLayers,
          !inClass(width) || !inClass(height) || width * height >= 1024 * 1024
            ? 1
            : 16,
        );
        const texture = device.createTexture({
          size: { width, height, depthOrArrayLayers: slices },
          mipLevelCount,
          format,
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            (source.kind === "rgba" ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
          label: "mesh base-color pages",
        });
        const bytes = slices * meshTextureBytes(source);
        page = {
          texture,
          sampler: device.createSampler(samplerFor(source.sampler)),
          free: Array.from({ length: slices }, (_, i) => slices - 1 - i),
          size: 0,
          bytes,
        };
        allocatedBytes += bytes;
        bucket.push(page);
      }
      const target = page;
      const category = bucket;
      const layer = page.free.pop()!;
      if (source.kind === "compressed") {
        source.levels.forEach(({ width, height, data }, mipLevel) => {
          device.queue.writeTexture(
            { texture: target.texture, mipLevel, origin: [0, 0, layer] },
            data as Uint8Array<ArrayBuffer>,
            {
              bytesPerRow: Math.ceil(width / 4) * 16,
              rowsPerImage: Math.ceil(height / 4),
            },
            {
              width: Math.ceil(width / 4) * 4,
              height: Math.ceil(height / 4) * 4,
              depthOrArrayLayers: 1,
            },
          );
        });
      } else {
        device.queue.writeTexture(
          { texture: target.texture, origin: [0, 0, layer] },
          source.rgba as Uint8Array<ArrayBuffer>,
          { bytesPerRow: width * 4, rowsPerImage: height },
          { width, height, depthOrArrayLayers: 1 },
        );
        if (mipLevelCount > 1) {
          encoder ??= device.createCommandEncoder({
            label: "mesh texture mipmaps",
          });
          encodeRasterMipmaps(device, target.texture, layer, encoder);
        }
      }
      page.size += 1;
      const slot = { page, layer };
      bindings.set(source, {
        slot,
        count: 1,
        release() {
          target.free.push(layer);
          target.size -= 1;
          if (target.size) return;
          target.texture.destroy();
          category.splice(category.indexOf(target), 1);
          allocatedBytes -= target.bytes;
          if (!category.length) buckets.delete(key);
        },
      });
      return slot;
    },
    release(source: DecodedTexture) {
      const entry = bindings.get(source);
      if (!entry || --entry.count > 0) return;
      bindings.delete(source);
      entry.release();
    },
    submit() {
      if (!encoder) return;
      device.queue.submit([encoder.finish()]);
      encoder = undefined;
    },
    bytes: () => allocatedBytes,
    dispose() {
      for (const pages of buckets.values())
        for (const page of pages) page.texture.destroy();
      buckets.clear();
      bindings.clear();
      allocatedBytes = 0;
      encoder = undefined;
    },
  };
};

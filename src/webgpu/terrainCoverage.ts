import { enuBasis } from "../core/ellipsoid";
import type { Bounds, Vec3 } from "../core/geometry";
import {
  ecefDirectionToScene,
  sceneToGeodetic,
  type SceneFrame,
} from "../core/sceneFrame";
import { dot } from "../core/vec3";

export type TerrainCoverageProjection = {
  readonly origin: Vec3;
  readonly east: Vec3;
  readonly north: Vec3;
  readonly up: Vec3;
  readonly depth: number;
  readonly width: number;
  readonly height: number;
  /** Texels along each edge of the coverage map. */
  readonly resolution: number;
};

/** Return false to redraw this region once its pipeline is ready. */
export type TerrainCoverageDraw = (
  pass: GPURenderPassEncoder,
  projection: TerrainCoverageProjection,
  device: GPUDevice,
) => boolean;

type CoverageTile = { readonly bounds: Bounds };

type CoverageSource = {
  readonly frame?: SceneFrame;
  readonly draw: TerrainCoverageDraw;
  readonly getTiles: () => readonly CoverageTile[];
  readonly top: (
    location: Vec3,
    projection: TerrainCoverageProjection,
  ) => Vec3 | undefined;
};

type CoverageRegion = {
  readonly source: CoverageSource;
  readonly tiles: readonly CoverageTile[];
  readonly projection: TerrainCoverageProjection;
  readonly samples: Map<number, Vec3 | undefined>;
  readonly complete: boolean;
};

export type TerrainCoverageBinding = {
  readonly texture: GPUTexture;
  readonly transforms: GPUBuffer;
};

const components = [0, 1, 2] as const;

const coverageProjection = (
  tiles: readonly CoverageTile[],
  resolution: number,
  frame?: SceneFrame,
): TerrainCoverageProjection => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const { bounds } of tiles) {
    for (const axis of components) {
      min[axis] = Math.min(min[axis], bounds.min[axis]);
      max[axis] = Math.max(max[axis], bounds.max[axis]);
    }
  }
  const origin: Vec3 = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  let east: Vec3 = [1, 0, 0];
  let north: Vec3 = [0, 1, 0];
  let up: Vec3 = [0, 0, 1];
  if (frame) {
    const { longitude, latitude } = sceneToGeodetic(frame, origin);
    const basis = enuBasis(longitude, latitude);
    east = ecefDirectionToScene(frame, basis.east);
    north = ecefDirectionToScene(frame, basis.north);
    up = ecefDirectionToScene(frame, basis.up);
  }
  const span = (direction: Vec3) =>
    Math.max(
      0.01,
      components.reduce<number>(
        (size, axis) =>
          size + Math.abs(direction[axis]) * (max[axis] - min[axis]),
        0,
      ) * 1.005,
    );
  return {
    origin,
    east,
    north,
    up,
    depth: span(up),
    width: span(east),
    height: span(north),
    resolution,
  };
};

const sampleSurfacePoint = (
  { source, projection, samples }: CoverageRegion,
  point: Vec3,
) => {
  const {
    origin: baseOrigin,
    east,
    north,
    width,
    height,
    resolution,
  } = projection;
  const delta: Vec3 = [
    point[0] - baseOrigin[0],
    point[1] - baseOrigin[1],
    point[2] - baseOrigin[2],
  ];
  const x = Math.floor((dot(delta, east) / width + 0.5) * resolution);
  const y = Math.floor((0.5 - dot(delta, north) / height) * resolution);
  if (x < 0 || x >= resolution || y < 0 || y >= resolution) return;
  const index = y * resolution + x;
  if (!samples.has(index)) {
    // Sample the same texel center as the terrain shader.
    const u = ((x + 0.5) / resolution - 0.5) * width;
    const v = (0.5 - (y + 0.5) / resolution) * height;
    const center: Vec3 = [
      baseOrigin[0] + east[0] * u + north[0] * v,
      baseOrigin[1] + east[1] * u + north[1] * v,
      baseOrigin[2] + east[2] * u + north[2] * v,
    ];
    if (samples.size >= 1024) samples.clear();
    samples.set(index, source.top(center, projection));
  }
  return samples.get(index);
};

const writeTransforms = (
  device: GPUDevice,
  transforms: GPUBuffer,
  regions: readonly CoverageRegion[],
) => {
  const values = new Float32Array(regions.length * 16);
  regions.forEach((region, index) => {
    const { origin, east, north, width, height } = region.projection;
    const start = index * 16;
    for (const axis of components) {
      const high = Math.fround(origin[axis]);
      values[start + axis] = high;
      values[start + 4 + axis] = origin[axis] - high;
      values[start + 8 + axis] = east[axis] / width;
      values[start + 12 + axis] = -north[axis] / height;
    }
  });
  device.queue.writeBuffer(transforms, 0, values);
};

export function createTerrainCoverage() {
  const sources = new Set<CoverageSource>();
  let binding: TerrainCoverageBinding | undefined;
  let current: TerrainCoverageBinding | undefined;
  let deviceSeen: GPUDevice | undefined;
  let previous: readonly CoverageRegion[] = [];

  const release = () => {
    binding?.texture.destroy();
    binding?.transforms.destroy();
    binding = undefined;
    current = undefined;
    deviceSeen = undefined;
    previous = [];
  };

  return {
    add(source: CoverageSource) {
      sources.add(source);
      return () => sources.delete(source);
    },
    binding: () => current,
    heightAt(frame: SceneFrame, point: Vec3) {
      if (!current) return;
      let highest: number | undefined;
      for (const region of previous) {
        if (!sources.has(region.source)) continue;
        const top = sampleSurfacePoint(region, point);
        if (!top) continue;
        const height = sceneToGeodetic(frame, top).height;
        highest = Math.max(highest ?? height, height);
      }
      return highest;
    },
    encode(
      device: GPUDevice,
      encoder: GPUCommandEncoder,
      size: readonly [number, number],
    ) {
      current = undefined;
      if (!size[0] || !size[1]) return;
      const visible = Array.from(sources, (source) => ({
        source,
        tiles: source.getTiles(),
      })).filter(({ tiles }) => tiles.length);
      if (!visible.length) {
        release();
        return;
      }
      const count = Math.min(
        visible.length,
        device.limits.maxTextureArrayLayers,
      );
      // Split 32 MiB of r8unorm storage across visible sites.
      const resolution = Math.min(
        1024,
        device.limits.maxTextureDimension2D,
        Math.floor(Math.sqrt((32 * 1024 ** 2) / count)),
      );
      if (
        deviceSeen !== device ||
        binding?.texture.depthOrArrayLayers !== count
      ) {
        release();
        deviceSeen = device;
        binding = {
          texture: device.createTexture({
            label: "terrain footprints",
            format: "r8unorm",
            size: [resolution, resolution, count],
            usage:
              GPUTextureUsage.RENDER_ATTACHMENT |
              GPUTextureUsage.TEXTURE_BINDING,
          }),
          transforms: device.createBuffer({
            label: "terrain footprint transforms",
            size: count * 64,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
          }),
        };
      }
      let changed = false;
      const regions = visible
        .slice(0, count)
        .map(({ source, tiles }, index) => {
          const cachedRegion = previous[index];
          if (
            cachedRegion?.complete &&
            cachedRegion.source === source &&
            cachedRegion.tiles.length === tiles.length &&
            cachedRegion.tiles.every((tile, i) => tile === tiles[i])
          )
            return cachedRegion;
          const projection = coverageProjection(
            tiles,
            resolution,
            source.frame,
          );
          const pass = encoder.beginRenderPass({
            label: "terrain coverage",
            colorAttachments: [
              {
                view: binding!.texture.createView({
                  dimension: "2d",
                  baseArrayLayer: index,
                  arrayLayerCount: 1,
                }),
                loadOp: "clear",
                storeOp: "store",
                clearValue: [0, 0, 0, 0],
              },
            ],
          });
          let complete: boolean;
          try {
            complete = source.draw(pass, projection, device);
          } finally {
            pass.end();
          }
          changed = true;
          return { source, tiles, projection, samples: new Map(), complete };
        });
      if (changed) writeTransforms(device, binding!.transforms, regions);
      previous = regions;
      current = binding;
    },
    bytes: () =>
      binding
        ? binding.texture.width *
            binding.texture.height *
            binding.texture.depthOrArrayLayers +
          binding.transforms.size
        : 0,
    release,
  };
}

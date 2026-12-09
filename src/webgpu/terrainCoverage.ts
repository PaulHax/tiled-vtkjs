import { enuBasis } from "../core/ellipsoid";
import type { Bounds, Vec3 } from "../core/geometry";
import {
  ecefDirectionToScene,
  sceneToGeodetic,
  type SceneFrame,
} from "../core/sceneFrame";

export type TerrainCoverageProjection = {
  readonly origin: Vec3;
  readonly east: Vec3;
  readonly north: Vec3;
  readonly width: number;
  readonly height: number;
};

export type TerrainCoverageDraw = (
  pass: GPURenderPassEncoder,
  projection: TerrainCoverageProjection,
  device: GPUDevice,
) => void;

type CoverageTile = { readonly bounds: Bounds };

type CoverageSource = {
  readonly frame?: SceneFrame;
  readonly draw: TerrainCoverageDraw;
  readonly getTiles: () => readonly CoverageTile[];
};

type CoverageRegion = {
  readonly source: CoverageSource;
  readonly tiles: readonly CoverageTile[];
  readonly projection: TerrainCoverageProjection;
};

export type TerrainCoverageBinding = {
  readonly texture: GPUTexture;
  readonly transforms: GPUBuffer;
};

const components = [0, 1, 2] as const;

const projectionFor = (
  tiles: readonly CoverageTile[],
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
  if (frame) {
    const { longitude, latitude } = sceneToGeodetic(frame, origin);
    const basis = enuBasis(longitude, latitude);
    east = ecefDirectionToScene(frame, basis.east);
    north = ecefDirectionToScene(frame, basis.north);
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
  return { origin, east, north, width: span(east), height: span(north) };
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
      // Keep the atlas bounded as additional replacement sites become visible.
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
      const next = visible.slice(0, count).map(({ source, tiles }, index) => {
        const prior = previous[index];
        if (
          prior?.source === source &&
          prior.tiles.length === tiles.length &&
          prior.tiles.every((tile, i) => tile === tiles[i])
        )
          return prior;
        const projection = projectionFor(tiles, source.frame);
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
        try {
          source.draw(pass, projection, device);
        } finally {
          pass.end();
        }
        changed = true;
        return { source, tiles, projection };
      });
      if (changed) writeTransforms(device, binding!.transforms, next);
      previous = next;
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

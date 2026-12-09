import type { vtkWebGPUGaussianPageStorage } from "@kitware/vtk.js/Rendering/WebGPU/GaussianPageStorage";

import type { Bounds } from "../../core/geometry";
import type {
  TerrainCoverageDraw,
  TerrainCoverageProjection,
} from "../../webgpu/terrainCoverage";
import {
  SPLAT_PAGE_TUPLES,
  SPLAT_TUPLE_FLOATS,
  type SplatTilePages,
} from "../splatPageData";

type CoverageTile = {
  readonly tile: SplatTilePages;
  readonly bounds: Bounds;
};

type Page = {
  readonly slot: number;
  readonly count: number;
};

const maximumOpacity = 1000;
const opacitySupport = (opacity: number) =>
  3 + 0.7 * (Math.sqrt(1 + Math.E * Math.log(Math.max(1, opacity))) - 1);

function supportedRadius(opacity: number, cutoff: number) {
  const alpha = Math.min(maximumOpacity, opacity);
  if (!(alpha > 0) || Math.min(1, alpha) <= cutoff) return 0;
  const support = opacitySupport(alpha);
  if (!(cutoff > 0)) return support;
  const limit =
    alpha <= 1 ? cutoff / alpha : -Math.expm1(Math.log1p(-cutoff) / alpha);
  return Math.min(support, Math.sqrt(-2 * Math.log(limit)));
}

function supportedBounds(
  tile: SplatTilePages,
  cutoff: number,
): Bounds | undefined {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (const { origin, tuples } of tile.pages) {
    for (let i = 0; i < tuples.length; i += SPLAT_TUPLE_FLOATS) {
      const support = supportedRadius(tuples[i + 3]!, cutoff);
      if (!(support > 0)) continue;

      const w = tuples[i + 8]!;
      const x = tuples[i + 9]!;
      const y = tuples[i + 10]!;
      const z = tuples[i + 11]!;
      const squaredLength = w * w + x * x + y * y + z * z;
      const twice = squaredLength > 0 ? 2 / squaredLength : 0;
      const xx = x * x * twice;
      const yy = y * y * twice;
      const zz = z * z * twice;
      const xy = x * y * twice;
      const xz = x * z * twice;
      const yz = y * z * twice;
      const wx = w * x * twice;
      const wy = w * y * twice;
      const wz = w * z * twice;
      const sx = tuples[i + 4]!;
      const sy = tuples[i + 5]!;
      const sz = tuples[i + 6]!;
      const east =
        support *
        Math.hypot(sx * (1 - yy - zz), sy * (xy - wz), sz * (xz + wy));
      const north =
        support *
        Math.hypot(sx * (xy + wz), sy * (1 - xx - zz), sz * (yz - wx));
      const up =
        support *
        Math.hypot(sx * (xz - wy), sy * (yz + wx), sz * (1 - xx - yy));
      const a = origin[0] + tuples[i]!;
      const b = origin[1] + tuples[i + 1]!;
      const c = origin[2] + tuples[i + 2]!;
      min[0] = Math.min(min[0], a - east);
      min[1] = Math.min(min[1], b - north);
      min[2] = Math.min(min[2], c - up);
      max[0] = Math.max(max[0], a + east);
      max[1] = Math.max(max[1], b + north);
      max[2] = Math.max(max[2], c + up);
    }
  }

  return min[0] <= max[0] ? { min, max } : undefined;
}

const shader = `
struct Projection {
  east: vec4f,
  north: vec4f,
};

struct Splat {
  position: vec4f,
  scale: vec4f,
  rotation: vec4f,
  color: vec4f,
};

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) offset: vec2f,
  @location(1) @interpolate(flat) opacity: f32,
};

@group(0) @binding(0) var<uniform> projection: Projection;
@group(0) @binding(1) var<storage, read> splats: array<Splat>;
@group(0) @binding(2) var<storage, read> pageOffsets: array<vec2f>;

fn quaternionMatrix(raw: vec4f) -> mat3x3f {
  var q = vec4f(1.0, 0.0, 0.0, 0.0);
  let squaredLength = dot(raw, raw);
  if (squaredLength > 0.0) {
    q = raw * inverseSqrt(squaredLength);
  }
  let w = q.x;
  let x = q.y;
  let y = q.z;
  let z = q.w;
  return mat3x3f(
    vec3f(1.0 - 2.0 * (y*y + z*z), 2.0 * (x*y + w*z), 2.0 * (x*z - w*y)),
    vec3f(2.0 * (x*y - w*z), 1.0 - 2.0 * (x*x + z*z), 2.0 * (y*z + w*x)),
    vec3f(2.0 * (x*z + w*y), 2.0 * (y*z - w*x), 1.0 - 2.0 * (x*x + y*y))
  );
}

fn powerOpacityRadius(opacity: f32) -> f32 {
  return 3.0 + 0.7 * (sqrt(1.0 + ${Math.E} * log(max(1.0, opacity))) - 1.0);
}

@vertex fn vertex(
  @builtin(vertex_index) cornerId: u32,
  @builtin(instance_index) index: u32
) -> Vertex {
  let splat = splats[index];
  let opacity = clamp(splat.position.w, 0.0, ${maximumOpacity}.0);
  let hidden = Vertex(vec4f(0.0, 0.0, 2.0, 1.0), vec2f(0.0), 0.0);
  if (!(opacity > 0.0) || min(1.0, opacity) <= projection.east.w) {
    return hidden;
  }

  let rotation = quaternionMatrix(splat.rotation);
  let basis = mat3x3f(
    rotation[0] * splat.scale.x,
    rotation[1] * splat.scale.y,
    rotation[2] * splat.scale.z
  );
  let east = projection.east.xyz * basis;
  let north = projection.north.xyz * basis;

  // The projected covariance is J * J^T for the east and north rows of J.
  // Its triangular factor maps a unit circle to the ground ellipse.
  let a = length(east);
  let area = length(cross(east, north));
  if (!(a > 0.0 && area > 0.0)) {
    return hidden;
  }
  let transform = mat2x2f(
    vec2f(a, dot(east, north) / a),
    vec2f(0.0, area / a)
  );
  let support = powerOpacityRadius(opacity);
  let corner = vec2f(f32(cornerId & 1u), f32(cornerId >> 1u)) * 2.0 - 1.0;
  let offset = corner * support;
  let center = pageOffsets[index / ${SPLAT_PAGE_TUPLES}u] + vec2f(
    dot(projection.east.xyz, splat.position.xyz),
    dot(projection.north.xyz, splat.position.xyz)
  );
  return Vertex(vec4f(center + transform * offset, 0.0, 1.0), offset, opacity);
}

@fragment fn fragment(input: Vertex) -> @location(0) f32 {
  let radiusSquared = dot(input.offset, input.offset);
  let opacity = input.opacity;
  let support = powerOpacityRadius(opacity);
  if (radiusSquared > support * support) {
    discard;
  }
  let gaussian = exp(-0.5 * radiusSquared);
  var alpha = opacity * gaussian;
  if (opacity > 1.0) {
    alpha = 1.0 - pow(1.0 - gaussian, opacity);
  }
  if (alpha <= 0.0 || alpha < projection.east.w) {
    discard;
  }
  return 1.0;
}
`;

const makeResources = (device: GPUDevice) => {
  const label = "splat terrain coverage";
  const module = device.createShaderModule({ label, code: shader });
  const pipeline = device.createRenderPipeline({
    label,
    layout: "auto",
    vertex: { module, entryPoint: "vertex" },
    fragment: {
      module,
      entryPoint: "fragment",
      targets: [{ format: "r8unorm" }],
    },
    primitive: { topology: "triangle-strip" },
  });
  const projection = device.createBuffer({
    label: "splat terrain coverage projection",
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const axes = new Float32Array(8);
  let bindGroup: GPUBindGroup | undefined;
  let boundTuples: GPUBuffer | undefined;
  let offsets: GPUBuffer | undefined;
  let values = new Float32Array(0);

  return {
    device,
    pipeline,
    prepare(
      tuples: GPUBuffer,
      storage: vtkWebGPUGaussianPageStorage,
      pages: readonly Page[],
      view: TerrainCoverageProjection,
      cutoff: number,
    ) {
      const pageCount = storage.getPageCount();
      if (values.length < 2 * pageCount) {
        offsets?.destroy();
        values = new Float32Array(2 * pageCount);
        offsets = device.createBuffer({
          label: "splat terrain coverage page offsets",
          size: values.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        bindGroup = undefined;
      }
      const eastScale = 2 / view.width;
      const northScale = 2 / view.height;
      for (let axis = 0; axis < 3; axis++) {
        axes[axis] = view.east[axis]! * eastScale;
        axes[4 + axis] = view.north[axis]! * northScale;
      }
      axes[3] = cutoff;
      const origins = storage.getPageOriginsByReference();
      let written = 0;
      for (const { slot } of pages) {
        const x = origins[slot * 3]! - view.origin[0];
        const y = origins[slot * 3 + 1]! - view.origin[1];
        const z = origins[slot * 3 + 2]! - view.origin[2];
        values[slot * 2] =
          eastScale * (x * view.east[0] + y * view.east[1] + z * view.east[2]);
        values[slot * 2 + 1] =
          northScale *
          (x * view.north[0] + y * view.north[1] + z * view.north[2]);
        written = Math.max(written, slot + 1);
      }
      device.queue.writeBuffer(projection, 0, axes);
      device.queue.writeBuffer(offsets!, 0, values, 0, written * 2);
      if (!bindGroup || boundTuples !== tuples) {
        boundTuples = tuples;
        bindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: projection } },
            { binding: 1, resource: { buffer: tuples } },
            { binding: 2, resource: { buffer: offsets! } },
          ],
        });
      }
      return bindGroup;
    },
    release() {
      projection.destroy();
      offsets?.destroy();
    },
  };
};

export function createSplatTerrainCoverage(options: {
  readonly visible: () => readonly SplatTilePages[];
  readonly storage: () => vtkWebGPUGaussianPageStorage | undefined;
  readonly slots: (tile: SplatTilePages) => readonly number[] | undefined;
  readonly alphaCutoff: number;
}) {
  const boundsByTile = new WeakMap<SplatTilePages, CoverageTile | undefined>();
  let visible: readonly SplatTilePages[] = [];
  let snapshot: readonly CoverageTile[] = [];
  let resources: ReturnType<typeof makeResources> | undefined;
  let disposed = false;

  const getTiles = () => {
    if (disposed) return snapshot;
    const next = options.visible();
    if (
      next.length !== visible.length ||
      next.some((tile, i) => tile !== visible[i])
    ) {
      visible = next;
      snapshot = next.flatMap((tile) => {
        if (!boundsByTile.has(tile)) {
          const bounds = supportedBounds(tile, options.alphaCutoff);
          boundsByTile.set(tile, bounds && { tile, bounds });
        }
        const coverage = boundsByTile.get(tile);
        return coverage ? [coverage] : [];
      });
    }
    return snapshot;
  };

  const draw: TerrainCoverageDraw = (pass, projection, device) => {
    const storage = options.storage();
    const tuples = storage?.getBuffer()?.getHandle();
    if (!storage || !tuples || disposed) return;
    const pages = snapshot.flatMap(({ tile }) =>
      (options.slots(tile) ?? []).map((slot, i) => ({
        slot,
        count: tile.pages[i]!.tuples.length / SPLAT_TUPLE_FLOATS,
      })),
    );
    if (!pages.length) return;
    if (resources?.device !== device) {
      resources?.release();
      resources = makeResources(device);
    }
    pass.setPipeline(resources.pipeline);
    pass.setBindGroup(
      0,
      resources.prepare(
        tuples,
        storage,
        pages,
        projection,
        options.alphaCutoff,
      ),
    );
    for (const { slot, count } of pages)
      pass.draw(4, count, 0, slot * SPLAT_PAGE_TUPLES);
  };

  const reset = () => {
    visible = [];
    snapshot = [];
    resources?.release();
    resources = undefined;
  };

  return {
    getTiles,
    draw,
    reset,
    release() {
      disposed = true;
      reset();
    },
  };
}

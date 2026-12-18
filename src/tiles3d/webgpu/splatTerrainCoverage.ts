import type { vtkWebGPUGaussianPageStorage } from "@kitware/vtk.js/Rendering/WebGPU/GaussianPageStorage";

import type { Bounds, Vec3 } from "../../core/geometry";
import { dot } from "../../core/vec3";
import { requestRenderPipeline } from "../../webgpu/renderPipelines";
import type {
  TerrainCoverageDraw,
  TerrainCoverageProjection,
} from "../../webgpu/terrainCoverage";
import {
  SPLAT_PAGE_TUPLES,
  SPLAT_TUPLE_FLOATS,
  splatPageCount,
  type SplatTilePages,
} from "../splatPageData";
import {
  maximumOpacity,
  maximumSupport,
  opacitySupport,
  supportedRadius,
} from "../splatSupport";

type SplatPage = SplatTilePages["pages"][number];
type CoveragePage = { readonly page: SplatPage; readonly bounds: Bounds };
type CoverageTile = {
  readonly tile: SplatTilePages;
  readonly bounds: Bounds;
  readonly pages: readonly CoveragePage[];
};

type Page = {
  readonly slot: number;
  readonly count: number;
};

const coverageTile = (
  tile: SplatTilePages,
  cutoff: number,
): CoverageTile | undefined => {
  if (tile.coverageCutoff !== cutoff)
    throw new RangeError(
      `Tile ${tile.id} uses coverage cutoff ${tile.coverageCutoff}. Requested ${cutoff}.`,
    );
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const pages = tile.pages.flatMap((page) => {
    const extent = page.coverage;
    if (!extent) return [];
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], extent.min[axis]);
      max[axis] = Math.max(max[axis], extent.max[axis]);
    }
    return [{ page, bounds: extent }];
  });
  if (pages.length) return { tile, pages, bounds: { min, max } };
};

/** Half a texel in meters along east and north. */
const halfTexel = ({
  width: boxWidth,
  height: boxHeight,
  resolution,
}: TerrainCoverageProjection) =>
  [boxWidth / (2 * resolution), boxHeight / (2 * resolution)] as const;

function horizontalBoundsContain(
  { min, max }: Bounds,
  point: Vec3,
  projected: TerrainCoverageProjection,
) {
  const { east: eastward, north: northward } = projected;
  const [eastMargin, northMargin] = halfTexel(projected);
  const center: Vec3 = [
    (min[0] + max[0]) / 2 - point[0],
    (min[1] + max[1]) / 2 - point[1],
    (min[2] + max[2]) / 2 - point[2],
  ];
  const radius = (axis: Vec3) =>
    (Math.abs(axis[0]) * (max[0] - min[0]) +
      Math.abs(axis[1]) * (max[1] - min[1]) +
      Math.abs(axis[2]) * (max[2] - min[2])) /
    2;
  return (
    Math.abs(dot(eastward, center)) <= radius(eastward) + eastMargin &&
    Math.abs(dot(northward, center)) <= radius(northward) + northMargin
  );
}

const segmentIntersectsDisk = (
  tileX: number,
  tileY: number,
  edgeX: number,
  edgeY: number,
  radius: number,
) => {
  const spanLength = edgeX * edgeX + edgeY * edgeY;
  const t =
    spanLength > 0
      ? Math.min(1, Math.max(0, -(tileX * edgeX + tileY * edgeY) / spanLength))
      : 0;
  const px = tileX + t * edgeX;
  const py = tileY + t * edgeY;
  return px * px + py * py <= radius * radius;
};

/**
 * Intersect the disk at the origin with the texel centered at (x, y) and
 * spanned by half-edges u and v. Mirror this test in WGSL.
 */
function texelIntersectsDisk(
  tileX: number,
  tileY: number,
  [ux, uy]: readonly [number, number],
  [vx, vy]: readonly [number, number],
  radius: number,
) {
  const determinant = ux * vy - uy * vx;
  if (determinant !== 0) {
    const s = (vx * tileY - vy * tileX) / determinant;
    const t = (uy * tileX - ux * tileY) / determinant;
    if (Math.abs(s) <= 1 && Math.abs(t) <= 1) return true;
  }
  return (
    segmentIntersectsDisk(
      tileX - ux - vx,
      tileY - uy - vy,
      2 * ux,
      2 * uy,
      radius,
    ) ||
    segmentIntersectsDisk(
      tileX + ux - vx,
      tileY + uy - vy,
      2 * vx,
      2 * vy,
      radius,
    ) ||
    segmentIntersectsDisk(
      tileX + ux + vx,
      tileY + uy + vy,
      -2 * ux,
      -2 * uy,
      radius,
    ) ||
    segmentIntersectsDisk(
      tileX - ux + vx,
      tileY - uy + vy,
      -2 * vx,
      -2 * vy,
      radius,
    )
  );
}

function projectedTop(
  tuples: Float32Array,
  i: number,
  projection: TerrainCoverageProjection,
  x: number,
  y: number,
  maskRadius: number,
  displayRadius: number,
) {
  const w = tuples[i + 8]!;
  const a = tuples[i + 9]!;
  const b = tuples[i + 10]!;
  const c = tuples[i + 11]!;
  const lengthSquared = w * w + a * a + b * b + c * c;
  const t = lengthSquared > 0 ? 2 / lengthSquared : 0;
  const sx = tuples[i + 4]!;
  const sy = tuples[i + 5]!;
  const sz = tuples[i + 6]!;
  const right: Vec3 = [
    sx * (1 - (b * b + c * c) * t),
    sx * (a * b + w * c) * t,
    sx * (a * c - w * b) * t,
  ];
  const forward: Vec3 = [
    sy * (a * b - w * c) * t,
    sy * (1 - (a * a + c * c) * t),
    sy * (b * c + w * a) * t,
  ];
  const vertical: Vec3 = [
    sz * (a * c + w * b) * t,
    sz * (b * c - w * a) * t,
    sz * (1 - (a * a + b * b) * t),
  ];
  const row = (axis: Vec3): Vec3 => [
    dot(axis, right),
    dot(axis, forward),
    dot(axis, vertical),
  ];
  const e = row(projection.east);
  const n = row(projection.north);
  const u = row(projection.up);
  const xx = dot(e, e);
  const xy = dot(e, n);
  const yy = dot(n, n);
  const det = xx * yy - xy * xy;
  if (!(det > 0)) return;
  // Test the transformed texel against a disk in inverse Cholesky coordinates.
  const diagonalLength = Math.sqrt(xx);
  const shear = xy / diagonalLength;
  const lower = Math.sqrt(det) / diagonalLength;
  const [halfEast, halfNorth] = halfTexel(projection);
  if (
    !texelIntersectsDisk(
      x / diagonalLength,
      (y - (shear * x) / diagonalLength) / lower,
      [
        halfEast / diagonalLength,
        (-shear * halfEast) / (diagonalLength * lower),
      ],
      [0, halfNorth / lower],
      maskRadius,
    )
  )
    return;
  let v = (yy * x - xy * y) / det;
  let p = (xx * y - xy * x) / det;
  let planarDistanceSquared = x * v + y * p;
  if (planarDistanceSquared > maskRadius * maskRadius) {
    // For an outside center, evaluate height where the radius meets the mask.
    const scale = maskRadius / Math.sqrt(planarDistanceSquared);
    v *= scale;
    p *= scale;
    planarDistanceSquared = maskRadius * maskRadius;
  }
  // The mask identifies which splats replace the ground. Within it,
  // clear the full support of the splat the user sees.
  const spare = displayRadius * displayRadius - planarDistanceSquared;
  const xu = dot(e, u);
  const yu = dot(n, u);
  const remaining = Math.max(
    0,
    dot(u, u) - (yy * xu * xu - 2 * xy * xu * yu + xx * yu * yu) / det,
  );
  return xu * v + yu * p + Math.sqrt(spare * remaining);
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
  @location(1) @interpolate(flat) texel: vec4f,
  @location(2) @interpolate(flat) radius: f32,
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

// Use the same standard deviation cutoff as supportedRadius.
fn cutoffRadius(opacity: f32) -> f32 {
  let support = powerOpacityRadius(opacity);
  let cutoff = projection.east.w;
  var limit = cutoff / opacity;
  if (opacity > 1.0) {
    limit = 1.0 - pow(1.0 - cutoff, 1.0 / opacity);
  }
  if (!(limit > 0.0)) {
    return support;
  }
  return min(support, sqrt(-2.0 * log(limit)));
}

fn segmentIntersectsDisk(start: vec2f, edge: vec2f, radius: f32) -> bool {
  let length = dot(edge, edge);
  var t = 0.0;
  if (length > 0.0) {
    t = clamp(-dot(start, edge) / length, 0.0, 1.0);
  }
  let nearest = start + t * edge;
  return dot(nearest, nearest) <= radius * radius;
}

// Match CPU disk coverage.
fn texelIntersectsDisk(center: vec2f, u: vec2f, v: vec2f, radius: f32) -> bool {
  let det = u.x * v.y - u.y * v.x;
  if (det != 0.0) {
    let s = (v.x * center.y - v.y * center.x) / det;
    let t = (u.y * center.x - u.x * center.y) / det;
    if (abs(s) <= 1.0 && abs(t) <= 1.0) {
      return true;
    }
  }
  return segmentIntersectsDisk(center - u - v, 2.0 * u, radius) ||
    segmentIntersectsDisk(center + u - v, 2.0 * v, radius) ||
    segmentIntersectsDisk(center + u + v, -2.0 * u, radius) ||
    segmentIntersectsDisk(center - u + v, -2.0 * v, radius);
}

@vertex fn vertex(
  @builtin(vertex_index) cornerId: u32,
  @builtin(instance_index) index: u32
) -> Vertex {
  let splat = splats[index];
  let opacity = clamp(splat.position.w, 0.0, ${maximumOpacity}.0);
  let hidden = Vertex(vec4f(0.0, 0.0, 2.0, 1.0), vec2f(0.0), vec4f(0.0), 0.0);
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

  // Apply the inverse Cholesky factor of J * J^T to work in disk space.
  let a = length(east);
  let area = length(cross(east, north));
  if (!(a > 0.0 && area > 0.0)) {
    return hidden;
  }
  let inverse = mat2x2f(
    vec2f(1.0 / a, -dot(east, north) / (a * area)),
    vec2f(0.0, a / area)
  );
  let radius = cutoffRadius(opacity);
  // Include texels touched only at their edges.
  let halfTexel = projection.north.w;
  let box = radius * sqrt(vec2f(dot(east, east), dot(north, north))) + halfTexel;
  let corner = vec2f(f32(cornerId & 1u), f32(cornerId >> 1u)) * 2.0 - 1.0;
  let center = pageOffsets[index / ${SPLAT_PAGE_TUPLES}u] + vec2f(
    dot(projection.east.xyz, splat.position.xyz),
    dot(projection.north.xyz, splat.position.xyz)
  );
  return Vertex(
    vec4f(center + corner * box, 0.0, 1.0),
    inverse * (corner * box),
    vec4f(inverse * vec2f(halfTexel, 0.0), inverse * vec2f(0.0, halfTexel)),
    radius
  );
}

@fragment fn fragment(input: Vertex) -> @location(0) f32 {
  if (!texelIntersectsDisk(input.offset, input.texel.xy, input.texel.zw, input.radius)) {
    discard;
  }
  return 1.0;
}
`;

const describePipeline = (device: GPUDevice): GPURenderPipelineDescriptor => {
  const label = "splat terrain coverage";
  const module = device.createShaderModule({ label, code: shader });
  return {
    label,
    layout: "auto",
    vertex: { module, entryPoint: "vertex" },
    fragment: {
      module,
      entryPoint: "fragment",
      targets: [{ format: "r8unorm" }],
    },
    primitive: { topology: "triangle-strip" },
  };
};

export const splatCoveragePipeline = (gpuDevice: GPUDevice) =>
  requestRenderPipeline(gpuDevice, "splat terrain coverage", () =>
    describePipeline(gpuDevice),
  );

const allocateCoverage = (device: GPUDevice, pipeline: GPURenderPipeline) => {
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
      axes[7] = 1 / view.resolution;
      const tileOrigins = storage.getPageOriginsByReference();
      let written = 0;
      for (const { slot } of pages) {
        const x = tileOrigins[slot * 3]! - view.origin[0];
        const y = tileOrigins[slot * 3 + 1]! - view.origin[1];
        const z = tileOrigins[slot * 3 + 2]! - view.origin[2];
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
  let boundsByTile = new WeakMap<SplatTilePages, CoverageTile | undefined>();
  let visible: readonly SplatTilePages[] = [];
  let snapshot: readonly CoverageTile[] = [];
  let resources: ReturnType<typeof allocateCoverage> | undefined;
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
          boundsByTile.set(tile, coverageTile(tile, options.alphaCutoff));
        }
        const coverage = boundsByTile.get(tile);
        return coverage ? [coverage] : [];
      });
    }
    return snapshot;
  };

  const top = (
    point: Vec3,
    projection: TerrainCoverageProjection,
  ): Vec3 | undefined => {
    const { east, north, up } = projection;
    const [halfEast, halfNorth] = halfTexel(projection);
    let maximum = -Infinity;
    for (const tile of snapshot) {
      if (!horizontalBoundsContain(tile.bounds, point, projection)) continue;
      for (const {
        page: { origin, tuples },
        bounds,
      } of tile.pages) {
        if (!horizontalBoundsContain(bounds, point, projection)) continue;
        const delta: Vec3 = [
          point[0] - origin[0],
          point[1] - origin[1],
          point[2] - origin[2],
        ];
        const x = dot(east, delta);
        const y = dot(north, delta);
        const z = dot(up, delta);
        for (let i = 0; i < tuples.length; i += SPLAT_TUPLE_FLOATS) {
          const position: Vec3 = [tuples[i]!, tuples[i + 1]!, tuples[i + 2]!];
          const dx = x - dot(east, position);
          const dy = y - dot(north, position);
          const width = Math.max(
            tuples[i + 4]!,
            tuples[i + 5]!,
            tuples[i + 6]!,
          );
          const opacity = tuples[i + 3]!;
          if (
            Math.abs(dx) > width * maximumSupport + halfEast ||
            Math.abs(dy) > width * maximumSupport + halfNorth
          )
            continue;
          const sigma = supportedRadius(opacity, options.alphaCutoff);
          if (
            !(sigma > 0) ||
            Math.abs(dx) > width * sigma + halfEast ||
            Math.abs(dy) > width * sigma + halfNorth
          )
            continue;
          const upper = projectedTop(
            tuples,
            i,
            projection,
            dx,
            dy,
            sigma,
            opacitySupport(Math.min(maximumOpacity, opacity)),
          );
          if (upper !== undefined)
            maximum = Math.max(maximum, dot(up, position) - z + upper);
        }
      }
    }
    if (Number.isFinite(maximum))
      return [
        point[0] + up[0] * maximum,
        point[1] + up[1] * maximum,
        point[2] + up[2] * maximum,
      ];
  };

  const draw: TerrainCoverageDraw = (pass, projection, device) => {
    const storage = options.storage();
    const tuples = storage?.getBuffer()?.getHandle();
    if (!storage || !tuples || disposed) return true;
    const storagePages = snapshot.flatMap(({ tile }) =>
      (options.slots(tile) ?? []).map((slot, i) => ({
        slot,
        count: splatPageCount(tile.pages[i]!),
      })),
    );
    if (!storagePages.length) return true;
    if (resources?.device !== device) {
      const renderPipeline = splatCoveragePipeline(device);
      if (!renderPipeline) return false;
      resources?.release();
      resources = allocateCoverage(device, renderPipeline);
    }
    pass.setPipeline(resources.pipeline);
    pass.setBindGroup(
      0,
      resources.prepare(
        tuples,
        storage,
        storagePages,
        projection,
        options.alphaCutoff,
      ),
    );
    for (const { slot, count } of storagePages)
      pass.draw(4, count, 0, slot * SPLAT_PAGE_TUPLES);
    return true;
  };

  const reset = () => {
    visible = [];
    snapshot = [];
    resources?.release();
    resources = undefined;
  };

  return {
    invalidateBounds() {
      boundsByTile = new WeakMap();
      visible = [];
      snapshot = [];
    },
    getTiles,
    top,
    draw,
    reset,
    release() {
      disposed = true;
      reset();
    },
  };
}

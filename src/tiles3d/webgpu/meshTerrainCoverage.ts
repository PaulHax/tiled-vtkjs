import { requestRenderPipeline } from "../../webgpu/renderPipelines";
import type { TerrainCoverageDraw } from "../../webgpu/terrainCoverage";
import type { MeshTexturePage } from "./meshTexturePages";
import {
  RANGE_STRUCT_WGSL,
  VERTEX_STRIDE,
  type TileMeshRange,
  type TileMeshStorage,
} from "./tileMeshStorage";

const shader =
  RANGE_STRUCT_WGSL +
  "\n" +
  [
    "struct Footprint { east: vec4f, north: vec4f, high: vec4f, low: vec4f };",
    "@group(0) @binding(0) var<uniform> footprint: Footprint;",
    "@group(0) @binding(1) var<storage, read> ranges: array<TileRange>;",
    "@group(1) @binding(0) var imageSampler: sampler;",
    "@group(1) @binding(1) var images: texture_2d_array<f32>;",
    "struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f,",
    "@location(1) alpha: f32, @location(2) @interpolate(flat) rangeIndex: u32 };",
    "@vertex fn vertex(@location(0) point: vec3f, @location(1) uv: vec2f,",
    "@location(2) color: vec4f, @builtin(instance_index) index: u32) -> Vertex {",
    "  let r = ranges[index];",
    "  let local = vec3f(dot(r.rot0.xyz, point), dot(r.rot1.xyz, point), dot(r.rot2.xyz, point));",
    "  let offset = (r.originHi.xyz - footprint.high.xyz) + (r.originLo.xyz - footprint.low.xyz);",
    "  let relative = local + offset;",
    "  let clip = vec4f(dot(footprint.east.xyz, relative), dot(footprint.north.xyz, relative), 0.5, 1.0);",
    "  return Vertex(clip, uv, color.a * r.color.a, index);",
    "}",
    "@fragment fn fragment(input: Vertex) -> @location(0) f32 {",
    "  let dx = dpdx(input.uv);",
    "  let dy = dpdy(input.uv);",
    "  let r = ranges[input.rangeIndex];",
    "  var alpha = input.alpha;",
    "  if (r.material.z > 0.5) { alpha = 1.0; }",
    "  else if (r.originLo.w >= 0.0) {",
    "    alpha *= textureSampleGrad(images, imageSampler, input.uv, i32(r.originLo.w), dx, dy).a;",
    "  }",
    "  if (r.material.x >= 0.0) {",
    "    if (alpha < r.material.x) { discard; }",
    "  } else if (alpha <= 0.0) { discard; }",
    "  return 1.0;",
    "}",
  ].join("\n");

const describePipeline = (
  gpuDevice: GPUDevice,
): GPURenderPipelineDescriptor => {
  const module = gpuDevice.createShaderModule({
    label: "terrain under the mesh",
    code: shader,
  });
  return {
    label: "terrain under the mesh",
    layout: "auto",
    vertex: {
      module,
      entryPoint: "vertex",
      buffers: [
        {
          arrayStride: VERTEX_STRIDE,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x3" },
            { shaderLocation: 1, offset: 16, format: "float32x2" },
            { shaderLocation: 2, offset: 24, format: "unorm8x4" },
          ],
        },
      ],
    },
    fragment: {
      module,
      entryPoint: "fragment",
      targets: [{ format: "r8unorm" }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
  };
};

const coveragePipeline = (gpuDevice: GPUDevice) =>
  requestRenderPipeline(gpuDevice, "terrain under the mesh", () =>
    describePipeline(gpuDevice),
  );

function meshCoverageResources(
  device: GPUDevice,
  renderPipeline: GPURenderPipeline,
) {
  const uniformBuffer = device.createBuffer({
    label: "project mesh onto terrain",
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const byImage = new WeakMap<MeshTexturePage, GPUBindGroup>();
  const byStorage = new WeakMap<GPUBuffer, GPUBindGroup>();
  const values = new Float32Array(16);

  return {
    pipeline: renderPipeline,
    prepare(buffer: GPUBuffer, projection: Parameters<TerrainCoverageDraw>[1]) {
      const { origin, east, north, width, height } = projection;
      origin.forEach((value, i) => {
        values[i] = (2 * east[i]!) / width;
        values[4 + i] = (2 * north[i]!) / height;
        values[8 + i] = Math.fround(value);
        values[12 + i] = value - values[8 + i]!;
      });
      device.queue.writeBuffer(uniformBuffer, 0, values);
      let group = byStorage.get(buffer);
      if (!group) {
        group = device.createBindGroup({
          layout: renderPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniformBuffer } },
            { binding: 1, resource: { buffer } },
          ],
        });
        byStorage.set(buffer, group);
      }
      return group;
    },
    bindImage(page: MeshTexturePage) {
      let group = byImage.get(page);
      if (!group) {
        group = device.createBindGroup({
          layout: renderPipeline.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: page.sampler },
            {
              binding: 1,
              resource: page.texture.createView({ dimension: "2d-array" }),
            },
          ],
        });
        byImage.set(page, group);
      }
      return group;
    },
    release: () => uniformBuffer.destroy(),
  };
}

export function createMeshTerrainCoverage(
  storage: () => TileMeshStorage | undefined,
) {
  let resources: ReturnType<typeof meshCoverageResources> | undefined;
  return {
    warm: (gpuDevice: GPUDevice) => void coveragePipeline(gpuDevice),
    draw(
      pass: GPURenderPassEncoder,
      projection: Parameters<TerrainCoverageDraw>[1],
      device: GPUDevice,
    ) {
      const mesh = storage();
      if (!mesh) return true;
      if (!resources) {
        const renderPipeline = coveragePipeline(device);
        if (!renderPipeline) return false;
        resources = meshCoverageResources(device, renderPipeline);
      }
      pass.setPipeline(resources.pipeline);
      pass.setBindGroup(0, resources.prepare(mesh.table(), projection));
      for (const slab of mesh.slabs()) {
        if (!slab.opaque.size) continue;
        pass.setVertexBuffer(0, slab.vertex);
        pass.setIndexBuffer(slab.index, "uint32");
        const submit = (range: TileMeshRange) => {
          pass.drawIndexed(
            range.index.count,
            1,
            range.index.start,
            range.vertex.start,
            range.id,
          );
        };
        for (const [page, ranges] of slab.opaque) {
          pass.setBindGroup(1, resources.bindImage(page));
          ranges.forEach(submit);
        }
      }
      return true;
    },
    release() {
      resources?.release();
      resources = undefined;
    },
  };
}

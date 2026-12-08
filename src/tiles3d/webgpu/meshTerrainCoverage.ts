import { multiply } from "../../core/mat4";
import { projectionMatrix, viewRotationMatrix } from "../../core/sceneCamera";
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
    "struct Camera { clip: mat4x4f, high: vec4f, low: vec4f };",
    "@group(0) @binding(0) var<uniform> camera: Camera;",
    "@group(0) @binding(1) var<storage, read> ranges: array<TileRange>;",
    "@group(1) @binding(0) var imageSampler: sampler;",
    "@group(1) @binding(1) var images: texture_2d_array<f32>;",
    "struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f,",
    "@location(1) alpha: f32, @location(2) @interpolate(flat) rangeIndex: u32 };",
    "@vertex fn vertex(@location(0) point: vec3f, @location(1) uv: vec2f,",
    "@location(2) color: vec4f, @builtin(instance_index) index: u32) -> Vertex {",
    "  let r = ranges[index];",
    "  let local = vec3f(dot(r.rot0.xyz, point), dot(r.rot1.xyz, point), dot(r.rot2.xyz, point));",
    "  let offset = (r.originHi.xyz - camera.high.xyz) + (r.originLo.xyz - camera.low.xyz);",
    "  return Vertex(camera.clip * vec4f(local + offset, 1.0), uv, color.a * r.color.a, index);",
    "}",
    "@fragment fn fragment(input: Vertex, @builtin(front_facing) front: bool) -> @location(0) f32 {",
    "  let dx = dpdx(input.uv);",
    "  let dy = dpdy(input.uv);",
    "  let r = ranges[input.rangeIndex];",
    "  let bayer = array<u32, 16>(0u, 8u, 2u, 10u, 12u, 4u, 14u, 6u, 3u, 11u, 1u, 9u, 15u, 7u, 13u, 5u);",
    "  let pixel = vec2u(input.position.xy);",
    "  let threshold = (f32(bayer[(pixel.y & 3u) * 4u + (pixel.x & 3u)]) + 0.5) / 16.0;",
    "  let fade = r.originHi.w;",
    "  if ((fade >= 0.0 && threshold >= fade) || (fade < 0.0 && threshold < 1.0 + fade)) { discard; }",
    "  if (r.material.w < 0.5 && !front) { discard; }",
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

function meshCoverageResources(device: GPUDevice) {
  const uniform = device.createBuffer({
    label: "terrain coverage camera",
    size: 96,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const module = device.createShaderModule({
    label: "mesh terrain coverage",
    code: shader,
  });
  const pipeline = device.createRenderPipeline({
    label: "mesh terrain coverage",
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
  });
  const byImage = new WeakMap<MeshTexturePage, GPUBindGroup>();
  const byStorage = new WeakMap<GPUBuffer, GPUBindGroup>();
  const values = new Float32Array(24);

  return {
    pipeline,
    prepare(buffer: GPUBuffer, camera: Parameters<TerrainCoverageDraw>[1]) {
      values.set(
        multiply(projectionMatrix(camera), viewRotationMatrix(camera)),
      );
      camera.eye.forEach((value, i) => {
        values[16 + i] = Math.fround(value);
        values[20 + i] = value - values[16 + i]!;
      });
      device.queue.writeBuffer(uniform, 0, values);
      let group = byStorage.get(buffer);
      if (!group) {
        group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniform } },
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
          layout: pipeline.getBindGroupLayout(1),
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
    release: () => uniform.destroy(),
  };
}

export function createMeshTerrainCoverage(
  storage: () => TileMeshStorage | undefined,
) {
  let resources: ReturnType<typeof meshCoverageResources> | undefined;
  return {
    draw(
      pass: GPURenderPassEncoder,
      camera: Parameters<TerrainCoverageDraw>[1],
      device: GPUDevice,
    ) {
      const mesh = storage();
      if (!mesh) return;
      resources ??= meshCoverageResources(device);
      pass.setPipeline(resources.pipeline);
      pass.setBindGroup(0, resources.prepare(mesh.table(), camera));
      for (const slab of mesh.slabs()) {
        if (!slab.opaque.size && !slab.translucent.length) continue;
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
        for (const range of slab.translucent) {
          pass.setBindGroup(
            1,
            resources.bindImage(range.image?.page ?? mesh.defaultPage()),
          );
          submit(range);
        }
      }
    },
    release() {
      resources?.release();
      resources = undefined;
    },
  };
}

import { renderPipelineNow, requestRenderPipeline } from "./renderPipelines";

export const rasterMipCount = (size: number): number =>
  Math.floor(Math.log2(size)) + 1;

export const rasterTileBytes = (width: number, height = width): number => {
  let bytes = 0;
  const levels = rasterMipCount(Math.max(width, height));
  for (let level = 0; level < levels; level++) {
    bytes += Math.max(1, width >> level) * Math.max(1, height >> level) * 4;
  }
  return bytes;
};

const shader = `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;

@vertex fn vertexMain(@builtin(vertex_index) vertex: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((vertex << 1u) & 2u), f32(vertex & 2u));
  return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let size = textureDimensions(source);
  let destination = max(size / 2u, vec2u(1u));
  if (all(size % 2u == vec2u(0u))) {
    return textureSampleLevel(source, linearSampler, position.xy / vec2f(destination), 0.0);
  }

  // Odd dimensions require up to three taps per axis.
  let scale = vec2f(size) / vec2f(destination);
  let start = floor(position.xy) * scale;
  let end = start + scale;
  let first = vec2i(floor(start));
  var color = vec4f(0.0);
  for (var y = 0; y < 3; y += 1) {
    for (var x = 0; x < 3; x += 1) {
      let texel = first + vec2i(x, y);
      let low = vec2f(texel);
      let overlap = max(vec2f(0.0), min(end, low + 1.0) - max(start, low));
      color += textureLoad(source, min(texel, vec2i(size) - 1), 0) * overlap.x * overlap.y;
    }
  }
  return color / (scale.x * scale.y);
}
`;

const mipDescriptor = (device: GPUDevice): GPURenderPipelineDescriptor => {
  const module = device.createShaderModule({ code: shader });
  return {
    label: "surface raster mipmaps",
    layout: "auto",
    vertex: { module, entryPoint: "vertexMain" },
    fragment: {
      module,
      entryPoint: "fragmentMain",
      targets: [{ format: "rgba8unorm" }],
    },
  };
};

const MIP_PIPELINE_KEY = "raster mipmaps";

/** Start compiling while raster tiles load. */
export const warmRasterMipmaps = (gpuDevice: GPUDevice): void => {
  requestRenderPipeline(gpuDevice, MIP_PIPELINE_KEY, () =>
    mipDescriptor(gpuDevice),
  );
};

const linearSamplers = new WeakMap<GPUDevice, GPUSampler>();
const mipLayouts = new WeakMap<GPURenderPipeline, GPUBindGroupLayout>();

export const encodeRasterMipmaps = (
  device: GPUDevice,
  texture: GPUTexture,
  layer: number,
  encoder: GPUCommandEncoder,
): void => {
  if (texture.mipLevelCount <= 1) return;
  // The upload frame samples every mip level.
  const pipeline = renderPipelineNow(device, MIP_PIPELINE_KEY, () =>
    mipDescriptor(device),
  );
  let layout = mipLayouts.get(pipeline);
  if (!layout) {
    layout = pipeline.getBindGroupLayout(0);
    mipLayouts.set(pipeline, layout);
  }
  let sampler = linearSamplers.get(device);
  if (!sampler) {
    sampler = device.createSampler({
      minFilter: "linear",
      magFilter: "linear",
    });
    linearSamplers.set(device, sampler);
  }
  const view = (level: number) =>
    texture.createView({
      dimension: "2d",
      baseMipLevel: level,
      mipLevelCount: 1,
      baseArrayLayer: layer,
      arrayLayerCount: 1,
    });

  let source = view(0);
  for (let level = 1; level < texture.mipLevelCount; level += 1) {
    const destination = view(level);
    const bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: source },
        { binding: 1, resource: sampler },
      ],
    });
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: destination, loadOp: "clear", storeOp: "store" },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    source = destination;
  }
};

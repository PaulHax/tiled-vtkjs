export const rasterMipCount = (size: number): number =>
  Math.floor(Math.log2(size)) + 1;

export const rasterTileBytes = (size: number): number => {
  let bytes = 0;
  for (let side = size; side >= 1; side = Math.floor(side / 2)) {
    bytes += side * side * 4;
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

  // A destination texel can cover three source texels when the size is odd.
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

const createDownsampler = (device: GPUDevice) => {
  const module = device.createShaderModule({ code: shader });
  const pipeline = device.createRenderPipeline({
    label: "surface raster mipmaps",
    layout: "auto",
    vertex: { module, entryPoint: "vertexMain" },
    fragment: {
      module,
      entryPoint: "fragmentMain",
      targets: [{ format: "rgba8unorm" }],
    },
  });
  return {
    pipeline,
    layout: pipeline.getBindGroupLayout(0),
    sampler: device.createSampler({ minFilter: "linear", magFilter: "linear" }),
  };
};

const downsamplers = new WeakMap<
  GPUDevice,
  ReturnType<typeof createDownsampler>
>();

export const generateRasterMipmaps = (
  device: GPUDevice,
  texture: GPUTexture,
  layer: number,
): void => {
  if (texture.mipLevelCount <= 1) return;
  let downsampler = downsamplers.get(device);
  if (!downsampler) {
    downsampler = createDownsampler(device);
    downsamplers.set(device, downsampler);
  }
  const { pipeline, layout, sampler } = downsampler;
  const encoder = device.createCommandEncoder({
    label: "surface raster mipmaps",
  });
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
  device.queue.submit([encoder.finish()]);
};

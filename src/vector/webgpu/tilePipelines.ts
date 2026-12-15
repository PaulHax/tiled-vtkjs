export const TILE_BLOCK_BYTES = 32;

/** Draw fills and strokes in local tile coordinates. */
const shaderCode = /* wgsl */ `
struct Tile {
  scale: vec2f,
  offset: vec2f,
  unitsPerTexel: f32,
}

struct Paint {
  color: vec4f,
  width: f32,
  dashUnit: f32,
  dashStart: u32,
  roundDash: u32,
  dash: vec4f,
  dashCount: u32,
  dashPeriod: f32,
  translate: vec2f,
}

@group(0) @binding(0) var<uniform> tile: Tile;
@group(1) @binding(0) var<uniform> paint: Paint;

fn clip(position: vec2f) -> vec4f {
  return vec4f(position * tile.scale + tile.offset, 0.0, 1.0);
}

@vertex fn fillVertex(@location(0) position: vec2i) -> @builtin(position) vec4f {
  return clip(vec2f(position) + paint.translate * tile.unitsPerTexel);
}

@fragment fn fillFragment() -> @location(0) vec4f {
  return paint.color;
}

struct LineVarying {
  @builtin(position) position: vec4f,
  @location(0) normal: vec2f,
  @location(1) @interpolate(flat) outset: f32,
  @location(2) along: f32,
}

@vertex fn lineVertex(
  @location(0) position: vec2i,
  @location(1) extrude: vec2f,
  @location(2) flags: vec2u,
  @location(3) distance: u32,
) -> LineVarying {
  let halfWidth = paint.width * 0.5;
  let outset = select(halfWidth + 0.5, 0.0, halfWidth == 0.0);
  // Restore the extrusion from signed normalized units.
  let offset = extrude * (127.0 / 63.0) * outset * tile.unitsPerTexel;
  var out: LineVarying;
  out.position = clip(
    vec2f(position) + paint.translate * tile.unitsPerTexel + offset,
  );
  out.normal = vec2f(f32(flags.x & 1u), f32((flags.x >> 1u) & 1u) * 2.0 - 1.0);
  out.outset = outset;
  out.along = f32(distance) * 0.5 / tile.unitsPerTexel;
  return out;
}

@fragment fn lineFragment(in: LineVarying) -> @location(0) vec4f {
  let across = length(in.normal) * in.outset;
  var alpha = clamp(in.outset - across, 0.0, 1.0);
  if (paint.dashCount > 0u) {
    let scale = max(paint.dashUnit, 1.0 / 1024.0);
    let period = paint.dashPeriod * scale;
    let t = in.along - floor(in.along / period) * period;
    var inside = paint.dashStart;
    var nearest = period;
    for (var i = 0u; i < paint.dashCount; i += 1u) {
      let edge = paint.dash[i] * scale;
      if (edge > 0.0 && t >= edge) {
        inside = 1u - inside;
      }
      let gap = abs(t - edge);
      nearest = min(nearest, min(gap, period - gap));
    }
    var signed = select(-nearest, nearest, inside == 1u);
    if (paint.roundDash == 1u) {
      // Rounded ends consume half a dash unit on either side.
      let radius = scale * 0.5;
      let across = abs(in.normal.y) * radius;
      signed = select(
        radius - length(vec2f(nearest, across)),
        length(vec2f(nearest, radius - across)),
        inside == 1u,
      );
    }
    alpha *= smoothstep(-1.0, 1.0, signed);
  }
  return paint.color * alpha;
}
`;

export const premultipliedOver: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

const createTilePipelines = (gpuDevice: GPUDevice) => {
  const loadedModule = gpuDevice.createShaderModule({
    label: "vector tile painter",
    code: shaderCode,
  });
  const block = (layerVisibility: number): GPUBindGroupLayout =>
    gpuDevice.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: layerVisibility,
          buffer: { type: "uniform", hasDynamicOffset: true },
        },
      ],
    });
  const tileBindings = block(GPUShaderStage.VERTEX);
  const paintBindings = block(GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT);
  const layoutSpec = gpuDevice.createPipelineLayout({
    bindGroupLayouts: [tileBindings, paintBindings],
  });
  const common = {
    layout: layoutSpec,
    primitive: { topology: "triangle-list", cullMode: "none" },
  } as const;
  const fragmentStage = (entryPoint: string): GPUFragmentState => ({
    module: loadedModule,
    entryPoint,
    targets: [{ format: "rgba8unorm", blend: premultipliedOver }],
  });
  return {
    tileLayout: tileBindings,
    paintLayout: paintBindings,
    fill: gpuDevice.createRenderPipeline({
      ...common,
      label: "vector tile fills",
      vertex: {
        module: loadedModule,
        entryPoint: "fillVertex",
        buffers: [
          {
            arrayStride: 4,
            attributes: [{ shaderLocation: 0, offset: 0, format: "sint16x2" }],
          },
        ],
      },
      fragment: fragmentStage("fillFragment"),
    }),
    line: gpuDevice.createRenderPipeline({
      ...common,
      label: "vector tile lines",
      vertex: {
        module: loadedModule,
        entryPoint: "lineVertex",
        buffers: [
          {
            arrayStride: 12,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "sint16x2" },
              { shaderLocation: 1, offset: 4, format: "snorm8x2" },
              { shaderLocation: 2, offset: 6, format: "uint8x2" },
              { shaderLocation: 3, offset: 8, format: "uint32" },
            ],
          },
        ],
      },
      fragment: fragmentStage("lineFragment"),
    }),
  };
};

export type TilePipelines = ReturnType<typeof createTilePipelines>;

const renderPipelines = new WeakMap<GPUDevice, TilePipelines>();

export const tilePipelines = (gpuDevice: GPUDevice): TilePipelines => {
  let cached = renderPipelines.get(gpuDevice);
  if (!cached) {
    cached = createTilePipelines(gpuDevice);
    renderPipelines.set(gpuDevice, cached);
  }
  return cached;
};

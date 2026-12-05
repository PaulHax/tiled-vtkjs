import macro from "@kitware/vtk.js/macros";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";
import { newStorageArray } from "@kitware/vtk.js/Rendering/WebGPU/Helpers/StorageArray";
import vtkWebGPUShaderCache from "@kitware/vtk.js/Rendering/WebGPU/ShaderCache";
import vtkWebGPUSimpleMapper from "@kitware/vtk.js/Rendering/WebGPU/SimpleMapper";
import vtkWebGPUUniformBuffer from "@kitware/vtk.js/Rendering/WebGPU/UniformBuffer";
import { registerOverride } from "@kitware/vtk.js/Rendering/WebGPU/ViewNodeFactory";

import { RASTER_GRID_SIDE } from "../core/rasterImagery";
import { RASTER_EDGE_FLAG, RASTER_PAGE_SLOT_STRIDE } from "./rasterPage";

/**
 * What one frame of the surface needs on the GPU. The surface layer owns the
 * buffers; this mapper only binds them and issues one instanced draw.
 */
export type SurfaceDrawState = {
  readonly patches: GPUBuffer;
  readonly positions: GPUBuffer;
  readonly uvs: GPUBuffer;
  readonly clipping?: GPUBuffer;
  readonly stitched?: GPUBuffer;
  readonly finerRaster?: GPUBuffer;
  readonly rasterEdges?: GPUBuffer;
  readonly instanceCount: number;
  /** Interior cells per patch side; the ring adds one cell on each side. */
  readonly segments: number;
  readonly viewRotation: Float32Array;
  readonly rasterTextures: readonly RasterTextureBinding[];
  readonly capMode: "stretch" | "flat";
  readonly capColor: readonly [number, number, number, number];
};

/** Offset, fallback colors, parameters, geometry slot, and raster cell transforms. */
export const MAX_RASTER_LAYERS = 4;
export const PATCH_RECORD_BYTES =
  80 + MAX_RASTER_LAYERS * RASTER_GRID_SIDE ** 2 * 16;

// Each instance is one patch. Its triangles are expanded from the vertex index,
// so every patch shares one topology and no index or vertex buffers are bound.
const vertexShader = `
//VTK::Renderer::Dec
//VTK::Mapper::Dec
//VTK::Surface::Dec
//VTK::IOStructs::Dec

@vertex fn main(
//VTK::IOStructs::Input
)
//VTK::IOStructs::Output
{
  var output: vertexOutput;
  let record = surfacePatches[input.instanceId];
  let cells = surfaceUBO.Cells;
  let cell = input.vertexId / 6u;
  let corner = input.vertexId % 6u;
  var dx = array<u32, 6>(0u, 1u, 1u, 0u, 1u, 0u);
  var dy = array<u32, 6>(0u, 0u, 1u, 0u, 1u, 1u);
  let column = cell % cells + dx[corner];
  let row = cell / cells + dy[corner];
  let index = record.base.x + row * (cells + 1u) + column;
  var local = surfacePositions[index].xyz;
  //VTK::Surface::Seams
  // The offset is origin minus eye, computed in doubles on the CPU, so only
  // small numbers reach f32 arithmetic here.
  let view = surfaceUBO.ViewRotation * vec4f(record.offset.xyz + local, 1.0);
  output.Position = rendererUBO.VCPCMatrix * view;
  output.uv = surfaceUVs[index];
  output.colorA = record.colorA;
  output.colorB = record.colorB;
  output.params = record.params;
  output.patchIndex = input.instanceId;
  return output;
}
`;

const fragmentShader = `
//VTK::Renderer::Dec
//VTK::Mapper::Dec
//VTK::Surface::Dec
//VTK::RasterEdge::Function
//VTK::RenderEncoder::Dec
//VTK::IOStructs::Dec

@fragment fn main(
//VTK::IOStructs::Input
)
//VTK::IOStructs::Output
{
  var output: fragmentOutput;
  let v = input.uv.y;
  //VTK::Surface::RasterGradients
  //VTK::Surface::Clip
  var computedColor: vec4f;
  if ((v < 0.0 || v > 1.0) && surfaceUBO.CapMode == 1u) {
    computedColor = surfaceUBO.CapColor;
  } else {
    let u = input.uv.x;
    let cv = clamp(v, 0.0, 1.0);
    computedColor = select(input.colorB, input.colorA, u < input.params.x);
    let checks = input.params.y;
    if (checks > 0.0) {
      let k = floor(u * checks) + floor(cv * checks);
      if (k - 2.0 * floor(k / 2.0) > 0.5) {
        computedColor = vec4f(computedColor.rgb * 0.7, computedColor.a);
      }
    }
    //VTK::Surface::Raster
  }
  //VTK::RenderEncoder::Impl
  return output;
}
`;

type Api = Record<string, any>;
type RasterTextureBinding = {
  readonly layer: number;
  readonly array: number;
  readonly texture: GPUTexture;
  readonly edgeOffset?: number;
};
const rasterBindingName = ({ layer, array }: RasterTextureBinding) =>
  `${layer}_${array}`;

const RASTER_ANISOTROPY = 8;
const RASTER_EDGE_BLEND_PIXELS = 12;
const rasterEdgeBlend = `
fn edgeMip(offset: u32, along: f32) -> f32 {
  var index = offset;
  while (index != 0u) {
    let span = surfaceRasterEdges[index];
    if (along < span.x) { return 0.0; }
    if (along < span.y) { return span.z; }
    index = select(0u, index + 1u, span.w > 0.0);
  }
  return 0.0;
}

fn rasterEdgeGradientScale(
  slot: u32, uv: vec2f, dx: vec2f, dy: vec2f, textureWidth: f32,
) -> f32 {
  let distance = vec4f(uv.x, 1.0 - uv.x, uv.y, 1.0 - uv.y);
  let texelStep = sqrt(dx * dx + dy * dy);
  let width = max(vec4f(texelStep.x, texelStep.x, texelStep.y, texelStep.y), vec4f(1e-9))
    * ${RASTER_EDGE_BLEND_PIXELS}.0;
  if (all(distance >= width)) { return 1.0; }

  let offsets = surfaceRasterEdges[slot];
  var edgeLods = vec4f(0.0);
  let along = uv.yx;
  for (var edge = 0u; edge < 4u; edge += 1u) {
    if (offsets[edge] > 0.0 && distance[edge] < width[edge]) {
      edgeLods[edge] = edgeMip(u32(offsets[edge]), along[edge / 2u]);
    }
  }
  if (all(edgeLods == vec4f(0.0))) { return 1.0; }

  // Estimate the anisotropic filter's mip from the footprint axes and the
  // sampler's aspect-ratio limit. Increase both gradients to keep the ratio.
  let x = dx * textureWidth;
  let y = dy * textureWidth;
  let xx = dot(x, x);
  let yy = dot(y, y);
  let xy = dot(x, y);
  let major = 0.5 * (xx + yy + length(vec2f(xx - yy, 2.0 * xy)));
  let determinant = x.x * y.y - x.y * y.x;
  let minor = determinant * determinant / max(major, 1e-12);
  let footprint = max(minor, major / ${RASTER_ANISOTROPY ** 2}.0);
  let mip = 0.5 * log2(max(footprint, 1e-12));
  let blend = 1.0 - smoothstep(vec4f(0.0), width, distance);
  let mipFloor = edgeLods * blend;
  let bias = select(vec4f(0.0), max(vec4f(0.0), mipFloor - mip), mipFloor > vec4f(0.0));
  return exp2(max(max(bias.x, bias.y), max(bias.z, bias.w)));
}
`;

function vtkTiledSurfaceMapper(publicAPI: Api, model: Api) {
  model.classHierarchy.push("vtkTiledSurfaceMapper");
  // Never used to frame the camera: the scene camera is owned by the library.
  publicAPI.getBounds = () => [-1, 1, -1, 1, -1, 1];
  publicAPI.getIsOpaque = () => true;
}

const extendSurfaceMapper = (
  publicAPI: Api,
  model: Api,
  initialValues: object = {},
) => {
  Object.assign(model, { drawState: null }, initialValues);
  vtkMapper.extend(publicAPI, model, initialValues);
  macro.setGet(publicAPI, model, ["drawState"]);
  vtkTiledSurfaceMapper(publicAPI, model);
};

export type TiledSurfaceMapper = {
  setDrawState(state: SurfaceDrawState | null): boolean;
  getDrawState(): SurfaceDrawState | null;
  modified(): void;
  delete(): void;
};

export const newSurfaceMapper = macro.newInstance(
  extendSurfaceMapper,
  "vtkTiledSurfaceMapper",
) as unknown as () => TiledSurfaceMapper;

const wrap = (buffer: GPUBuffer) => ({ getHandle: () => buffer });

function vtkWebGPUTiledSurfaceMapper(publicAPI: Api, model: Api) {
  model.classHierarchy.push("vtkWebGPUTiledSurfaceMapper");
  const patches = newStorageArray("surfacePatches", "SurfacePatch");
  const positions = newStorageArray("surfacePositions", "vec4f");
  const uvs = newStorageArray("surfaceUVs", "vec2f");
  const geometryBindings = [patches, positions, uvs];
  const clipping = newStorageArray("surfaceFootprints", "vec4f");
  const seamPositions = newStorageArray("surfaceStitchedPositions", "vec4f");
  const finerRaster = newStorageArray("surfaceFinerRaster", "vec4f");
  const rasterEdges = newStorageArray("surfaceRasterEdges", "vec4f");
  const rasterBindings = new WeakMap<GPUTexture, object[]>();
  const getRasterBindings = (entry: RasterTextureBinding): object[] => {
    const { texture } = entry;
    const name = rasterBindingName(entry);
    let bindings = rasterBindings.get(texture);
    if (bindings) return bindings;
    const view = texture.createView({ dimension: "2d-array" });
    const sampler = model.device.getHandle().createSampler({
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      maxAnisotropy: RASTER_ANISOTROPY,
    });
    // The BindGroup tracks replacement of these immutable bindables itself.
    const time = { getMTime: () => 0 };
    const visibility = GPUShaderStage.FRAGMENT;
    bindings = [
      {
        getBindGroupLayoutEntry: () => ({
          visibility,
          texture: { sampleType: "float", viewDimension: "2d-array" },
        }),
        getBindGroupEntry: () => ({ resource: view }),
        getBindGroupTime: () => time,
        getShaderCode: (binding: number, group: number) =>
          `@binding(${binding}) @group(${group}) var rasterPage${name}: texture_2d_array<f32>;`,
      },
      {
        getBindGroupLayoutEntry: () => ({
          visibility,
          sampler: { type: "filtering" },
        }),
        getBindGroupEntry: () => ({ resource: sampler }),
        getBindGroupTime: () => time,
        getShaderCode: (binding: number, group: number) =>
          `@binding(${binding}) @group(${group}) var rasterSampler${name}: sampler;`,
      },
    ];
    rasterBindings.set(texture, bindings);
    return bindings;
  };
  const wrapped = new WeakMap<GPUBuffer, ReturnType<typeof wrap>>();
  const bind = (storage: ReturnType<typeof newStorageArray>, b: GPUBuffer) => {
    let w = wrapped.get(b);
    if (!w) wrapped.set(b, (w = wrap(b)));
    storage.setBuffer(w as never);
  };

  publicAPI.buildPass = (prepass: boolean) => {
    if (!prepass) return;
    const parent = publicAPI.getFirstAncestorOfType("vtkWebGPUActor");
    const renderer = parent?.getFirstAncestorOfType("vtkWebGPURenderer");
    const device = renderer
      ?.getFirstAncestorOfType("vtkWebGPURenderWindow")
      ?.getDevice();
    if (model.device !== device) publicAPI.releaseGraphicsResources();
    model.WebGPUActor = parent;
    model.WebGPURenderer = renderer;
    model.device = device;
  };

  model.shaderReplacements.set(
    "replaceShaderSurface",
    (_hash: string, pipeline: Api) => {
      const vertex = pipeline.getShaderDescription("vertex");
      vertex.addBuiltinInput("u32", "@builtin(vertex_index) vertexId");
      vertex.addBuiltinInput("u32", "@builtin(instance_index) instanceId");
      vertex.addBuiltinOutput("vec4<f32>", "@builtin(position) Position");
      vertex.addOutput("vec2<f32>", "uv");
      vertex.addOutput("vec4<f32>", "colorA", "flat");
      vertex.addOutput("vec4<f32>", "colorB", "flat");
      vertex.addOutput("vec4<f32>", "params", "flat");
      vertex.addOutput("u32", "patchIndex", "flat");
      // The mapper's storage declarations reach both stages, so both need the
      // record type.
      for (const stage of [vertex, pipeline.getShaderDescription("fragment")]) {
        stage.setCode(
          vtkWebGPUShaderCache.substitute(
            stage.getCode(),
            "//VTK::Surface::Dec",
            `struct SurfacePatch { offset: vec4f, colorA: vec4f, colorB: vec4f, params: vec4f, base: vec4u, images: array<vec4f, ${MAX_RASTER_LAYERS * RASTER_GRID_SIDE ** 2}> };`,
          ).result,
        );
      }
      if (model.hasSurfaceSeams) {
        vertex.setCode(
          vtkWebGPUShaderCache.substitute(
            vertex.getCode(),
            "//VTK::Surface::Seams",
            `
  if (record.base.w > 0u) {
    let stride = cells + 1u;
    var seamOffset = 0xffffffffu;
    if (row < 2u) {
      seamOffset = row * stride + column;
    } else if (row >= stride - 2u) {
      seamOffset = (row - (stride - 2u) + 2u) * stride + column;
    } else if (column < 2u || column >= stride - 2u) {
      let seamColumn = select(column, column - (stride - 2u) + 2u, column >= stride - 2u);
      seamOffset = 4u * stride + (row - 2u) * 4u + seamColumn;
    }
    if (seamOffset != 0xffffffffu) {
      local = surfaceStitchedPositions[record.base.w - 1u + seamOffset].xyz;
    }
  }
`,
          ).result,
        );
      }
      const fragment = pipeline.getShaderDescription("fragment");
      if (model.hasSurfaceClips) {
        fragment.setCode(
          vtkWebGPUShaderCache.substitute(
            fragment.getCode(),
            "//VTK::Surface::Clip",
            `
  let clipRange = surfacePatches[input.patchIndex].base.yz;
  if (v >= 0.0 && v <= 1.0) {
    var clipIndex = clipRange.x;
    while (clipIndex < clipRange.y) {
      let bounds = surfaceFootprints[clipIndex];
      let firstEdge = clipIndex + 2u;
      let end = firstEdge + u32(surfaceFootprints[clipIndex + 1u].x);
      if (all(input.uv >= bounds.xy) && all(input.uv <= bounds.zw)) {
        var inside = false;
        for (var i = firstEdge; i < end; i += 1u) {
          let edge = surfaceFootprints[i];
          if ((edge.y > v) != (edge.w > v)) {
            let crossing = edge.x + (v - edge.y) / (edge.w - edge.y) * (edge.z - edge.x);
            if (input.uv.x < crossing) { inside = !inside; }
          }
        }
        if (inside) { discard; }
      }
      clipIndex = end;
    }
  }
`,
          ).result,
        );
      }
      const textures: SurfaceDrawState["rasterTextures"] = model.rasterTextures;
      const layers = new Map<number, RasterTextureBinding[]>();
      for (const entry of textures) {
        let layer = layers.get(entry.layer);
        if (!layer) layers.set(entry.layer, (layer = []));
        layer.push(entry);
      }
      if (layers.size) {
        if (model.hasRasterEdges) {
          fragment.setCode(
            vtkWebGPUShaderCache.substitute(
              fragment.getCode(),
              "//VTK::RasterEdge::Function",
              rasterEdgeBlend,
            ).result,
          );
        }
        // Derivatives must precede clipping and use patch UVs, which are
        // continuous across cells that bind different images or atlas pages.
        fragment.setCode(
          vtkWebGPUShaderCache.substitute(
            fragment.getCode(),
            "//VTK::Surface::RasterGradients",
            `
  let rasterDx = dpdx(input.uv);
  let rasterDy = dpdy(input.uv);
  let rasterAxes = vec2f(1.0, select(0.0, 1.0, v >= 0.0 && v <= 1.0));
`,
          ).result,
        );
        fragment.setCode(
          vtkWebGPUShaderCache.substitute(
            fragment.getCode(),
            "//VTK::Surface::Raster",
            `
    let uv = clamp(vec2f(u, cv), vec2f(0.0), vec2f(1.0));
    let cell = min(vec2u(uv * ${RASTER_GRID_SIDE}.0), vec2u(${RASTER_GRID_SIDE - 1}u));
    let index = cell.y * ${RASTER_GRID_SIDE}u + cell.x;
    ${[...layers]
      .map(
        ([layer, pages]) => `
    {
      let image = surfacePatches[input.patchIndex].images[${layer * RASTER_GRID_SIDE ** 2}u + index];
      var address = u32(max(0.0, image.w));
      var sampleUV = image.xy + uv * image.z;
      var sampleScale = image.z;
      ${
        model.hasFinerRaster
          ? `
      if (image.w < 0.0) {
        var node = (u32(-image.w) - 1u) * 2u;
        let fallback = surfaceFinerRaster[node];
        address = u32(fallback.w);
        sampleUV = fallback.xy + uv * fallback.z;
        sampleScale = fallback.z;
        var localScale = ${RASTER_GRID_SIDE}.0;
        var localUV = uv * ${RASTER_GRID_SIDE}.0 - vec2f(cell);
        loop {
          let doubled = localUV * 2.0;
          let quadrant = min(vec2u(doubled), vec2u(1u));
          let child = u32(surfaceFinerRaster[node + 1u][quadrant.y * 2u + quadrant.x]);
          if (child == 0u) { break; }
          localUV = doubled - vec2f(quadrant);
          localScale *= 2.0;
          node = (child - 1u) * 2u;
          let fineAddress = u32(surfaceFinerRaster[node].w);
          if (fineAddress != 0u) {
            address = fineAddress;
            sampleUV = localUV;
            sampleScale = localScale;
          }
        }
      }`
          : ""
      }
      if (address > 0u) {
        let addressInPage = i32(address % ${RASTER_EDGE_FLAG}u) - 1;
        let gradientX = rasterDx * rasterAxes * sampleScale;
        let gradientY = rasterDy * rasterAxes * sampleScale;
        var sample = vec4f(0.0);
        switch(address / ${RASTER_PAGE_SLOT_STRIDE}u) {
          ${pages
            .map((page) => {
              const name = rasterBindingName(page);
              const scale =
                page.edgeOffset === undefined
                  ? ""
                  : `if ((address & ${RASTER_EDGE_FLAG}u) != 0u) {
                  edgeScale = rasterEdgeGradientScale(${page.edgeOffset}u + u32(addressInPage), sampleUV, gradientX, gradientY, ${page.texture.width}.0);
                }`;
              return `case ${page.array}u: {
                var edgeScale = 1.0;
                ${scale}
                sample = textureSampleGrad(rasterPage${name}, rasterSampler${name}, sampleUV, addressInPage, gradientX * edgeScale, gradientY * edgeScale);
              }`;
            })
            .join("\n")}
          default: {}
        }
        computedColor = vec4f(sample.rgb + computedColor.rgb * (1.0 - sample.a), 1.0);
      }
    }`,
      )
      .join("\n")}`,
          ).result,
        );
      }
    },
  );

  publicAPI.computePipelineHash = () => {
    const atlas = (model.rasterTextures as SurfaceDrawState["rasterTextures"])
      .map((entry) =>
        entry.edgeOffset === undefined
          ? rasterBindingName(entry)
          : `${rasterBindingName(entry)}:${entry.edgeOffset}:${entry.texture.width}`,
      )
      .join(",");
    model.pipelineHash = `tiled-surface:${model.hasSurfaceClips ? 1 : 0}:${model.hasSurfaceSeams ? 1 : 0}:${model.hasFinerRaster ? 1 : 0}:${atlas}`;
  };

  publicAPI.opaquePass = (prepass: boolean) => {
    const state: SurfaceDrawState | null = model.renderable.getDrawState();
    if (!prepass || !model.device || !state || state.instanceCount === 0) {
      return;
    }
    if (model.WebGPURenderer.getSelector()) return;
    model.rasterTextures = state.rasterTextures;
    model.hasSurfaceClips = Boolean(state.clipping);
    model.hasSurfaceSeams = Boolean(state.stitched);
    model.hasFinerRaster = Boolean(state.finerRaster);
    model.hasRasterEdges = Boolean(state.rasterEdges);
    if (state.rasterEdges) bind(rasterEdges, state.rasterEdges);
    if (state.stitched) bind(seamPositions, state.stitched);
    if (state.clipping) bind(clipping, state.clipping);
    if (state.finerRaster) bind(finerRaster, state.finerRaster);
    model.additionalBindables = [
      ...geometryBindings,
      ...(state.clipping ? [clipping] : []),
      ...(state.stitched ? [seamPositions] : []),
      ...(state.finerRaster ? [finerRaster] : []),
      ...(state.rasterEdges ? [rasterEdges] : []),
      ...state.rasterTextures.flatMap(getRasterBindings),
    ];
    bind(patches, state.patches);
    bind(positions, state.positions);
    bind(uvs, state.uvs);
    const cells = state.segments + 2;
    model.UBO.setArray("ViewRotation", state.viewRotation);
    model.UBO.setArray("CapColor", [...state.capColor]);
    model.UBO.setValue("Cells", cells);
    model.UBO.setValue("CapMode", state.capMode === "flat" ? 1 : 0);
    model.UBO.sendIfNeeded(model.device);
    publicAPI.setNumberOfVertices(cells * cells * 6);
    publicAPI.setNumberOfInstances(state.instanceCount);
    const encoder = model.WebGPURenderer.getRenderEncoder();
    publicAPI.prepareToDraw(encoder);
    encoder.registerDrawCallback(model.pipeline, publicAPI.draw);
  };
}

const extendWebGPUSurfaceMapper = (
  publicAPI: Api,
  model: Api,
  initialValues: object = {},
) => {
  vtkWebGPUSimpleMapper.extend(publicAPI as never, model, {
    vertexShaderTemplate: vertexShader,
    fragmentShaderTemplate: fragmentShader,
    topology: "triangle-list",
    ...initialValues,
  });
  model.UBO = vtkWebGPUUniformBuffer.newInstance({ label: "surfaceUBO" });
  model.UBO.addEntry("ViewRotation", "mat4x4<f32>");
  model.UBO.addEntry("CapColor", "vec4<f32>");
  model.UBO.addEntry("Cells", "u32");
  model.UBO.addEntry("CapMode", "u32");
  vtkWebGPUTiledSurfaceMapper(publicAPI, model);
};

registerOverride(
  "vtkTiledSurfaceMapper",
  macro.newInstance(
    extendWebGPUSurfaceMapper,
    "vtkWebGPUTiledSurfaceMapper",
  ) as never,
);

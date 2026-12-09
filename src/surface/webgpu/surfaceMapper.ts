import macro from "@kitware/vtk.js/macros";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";
import { newStorageArray } from "@kitware/vtk.js/Rendering/WebGPU/Helpers/StorageArray";
import vtkWebGPUShaderCache from "@kitware/vtk.js/Rendering/WebGPU/ShaderCache";
import vtkWebGPUSimpleMapper from "@kitware/vtk.js/Rendering/WebGPU/SimpleMapper";
import vtkWebGPUUniformBuffer from "@kitware/vtk.js/Rendering/WebGPU/UniformBuffer";
import { registerOverride } from "@kitware/vtk.js/Rendering/WebGPU/ViewNodeFactory";

import {
  addProjectionShaders,
  createProjectionBindings,
  type ProjectionDraws,
} from "../../webgpu/projectedImages";
import type { TerrainCoverageBinding } from "../../webgpu/terrainCoverage";
import {
  MAX_RASTER_LAYERS,
  MAX_RASTER_PAGES,
} from "../../webgpu/surfaceTextureSlots";
import { RASTER_PAGE_SLOT_STRIDE } from "./rasterPage";

/**
 * What one frame of the surface needs on the GPU. The surface layer owns the
 * buffers; this mapper only binds them and issues one instanced draw.
 */
export type SurfaceDrawState = {
  readonly projected?: ProjectionDraws;
  readonly terrainCoverage?: () => TerrainCoverageBinding | undefined;
  readonly patches: GPUBuffer;
  readonly positions: GPUBuffer;
  readonly uvs: GPUBuffer;
  readonly clipping: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly instanceCount: number;
  /** Interior cells per patch side; the ring adds one cell on each side. */
  readonly segments: number;
  readonly viewRotation: Float32Array;
  readonly rasterTextures: readonly (readonly GPUTexture[])[];
  readonly eyeHigh: readonly number[];
  readonly eyeLow: readonly number[];
  readonly time: number;
  readonly capMode: "stretch" | "flat";
  readonly depth: "occluding" | "backdrop";
  readonly capColor: readonly [number, number, number, number];
};

/** Offset, fallback colors, parameters, geometry slot, and raster cell transforms. */
export const PATCH_RECORD_BYTES = 96 + MAX_RASTER_LAYERS * 3 * 16;

// Each instance is one patch. Its triangles are expanded from the vertex index,
// so every patch shares one topology and no index or vertex buffers are bound.
const vertexShader = `
//VTK::Renderer::Dec
//VTK::Mapper::Dec
//VTK::Surface::Dec
//VTK::ProjectedImage::Dec
//VTK::IOStructs::Dec

@vertex fn main(
//VTK::IOStructs::Input
)
//VTK::IOStructs::Output
{
  var output: vertexOutput;
  let patchIndex = surfaceIndices[input.instanceId];
  let record = surfacePatches[patchIndex];
  let cells = surfaceUBO.Cells;
  let cell = input.vertexId / 6u;
  let corner = input.vertexId % 6u;
  var dx = array<u32, 6>(0u, 1u, 1u, 0u, 1u, 0u);
  var dy = array<u32, 6>(0u, 0u, 1u, 0u, 1u, 1u);
  let column = cell % cells + dx[corner];
  let row = cell / cells + dy[corner];
  let index = record.base.x + row * (cells + 1u) + column;
  let local = surfacePositions[index].xyz;
  let offset = (record.high.xyz - surfaceUBO.EyeHigh.xyz) + (record.low.xyz - surfaceUBO.EyeLow.xyz);
  let view = surfaceUBO.ViewRotation * vec4f(offset + local, 1.0);
  output.Position = rendererUBO.VCPCMatrix * view;
  output.uv = surfaceUVs[index];
  output.colorA = record.colorA;
  output.colorB = record.colorB;
  output.params = record.params;
  output.patchIndex = patchIndex;
  //VTK::ProjectedImage::Position
  //VTK::Surface::GroundPosition
  output.Position.z = output.Position.z * surfaceUBO.DepthScale;
  return output;
}
`;

const fragmentShader = `
//VTK::Renderer::Dec
//VTK::Mapper::Dec
//VTK::Surface::Dec
//VTK::Surface::Sample
//VTK::ProjectedImage::Dec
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
  //VTK::ProjectedImage::Blend
  //VTK::Surface::TerrainCoverage
  //VTK::RenderEncoder::Impl
  return output;
}
`;

type Api = Record<string, any>;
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
  const indices = newStorageArray("surfaceIndices", "u32");
  const clipping = newStorageArray("surfaceFootprints", "vec4f");
  const coverageTransforms = newStorageArray("terrainTransforms", "vec4f");
  const projectedBindings = createProjectionBindings();
  const geometryBindings = [patches, positions, uvs, indices, clipping];
  const rasterBindings = new Map<number, WeakMap<GPUTexture, object>>();
  let rasterSampler: object | undefined;
  let masks = new WeakMap<GPUTexture, object>();
  const time = { getMTime: () => 0 };
  const visibility = GPUShaderStage.FRAGMENT;
  const coverageBinding = (texture: GPUTexture) => {
    const cached = masks.get(texture);
    if (cached) return cached;
    const view = texture.createView({ dimension: "2d-array" });
    const binding = {
      getBindGroupLayoutEntry: () => ({
        visibility,
        texture: { sampleType: "float", viewDimension: "2d-array" },
      }),
      getBindGroupEntry: () => ({ resource: view }),
      getBindGroupTime: () => time,
      getShaderCode: (index: number, group: number) =>
        "@binding(" +
        index +
        ") @group(" +
        group +
        ") var terrainCoverage: texture_2d_array<f32>;",
    };
    masks.set(texture, binding);
    return binding;
  };
  const getSampler = () => {
    if (rasterSampler) return rasterSampler;
    const sampler = model.device.getHandle().createSampler({
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      maxAnisotropy: 8,
    });
    return (rasterSampler = {
      getBindGroupLayoutEntry: () => ({
        visibility,
        sampler: { type: "filtering" },
      }),
      getBindGroupEntry: () => ({ resource: sampler }),
      getBindGroupTime: () => time,
      getShaderCode: (binding: number, group: number) =>
        `@binding(${binding}) @group(${group}) var surfaceSampler: sampler;`,
    });
  };
  const getRasterBinding = (
    texture: GPUTexture,
    layer: number,
    page: number,
  ) => {
    const index = layer * MAX_RASTER_PAGES + page;
    let byTexture = rasterBindings.get(index);
    if (!byTexture) rasterBindings.set(index, (byTexture = new WeakMap()));
    const cached = byTexture.get(texture);
    if (cached) return cached;
    const view = texture.createView({ dimension: "2d-array" });
    const binding = {
      getBindGroupLayoutEntry: () => ({
        visibility,
        texture: { sampleType: "float", viewDimension: "2d-array" },
      }),
      getBindGroupEntry: () => ({ resource: view }),
      getBindGroupTime: () => time,
      getShaderCode: (binding: number, group: number) =>
        `@binding(${binding}) @group(${group}) var surfacePage${layer}_${page}: texture_2d_array<f32>;`,
    };
    byTexture.set(texture, binding);
    return binding;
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
    if (model.device !== device) {
      publicAPI.releaseGraphicsResources();
      rasterSampler = undefined;
      rasterBindings.clear();
      masks = new WeakMap();
      projectedBindings.reset();
    }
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
            `struct SurfacePatch { high: vec4f, low: vec4f, colorA: vec4f, colorB: vec4f, params: vec4f, base: vec4u, images: array<vec4f, ${MAX_RASTER_LAYERS * 3}> };`,
          ).result,
        );
      }
      const fragment = pipeline.getShaderDescription("fragment");
      addProjectionShaders(
        { vertex, fragment },
        model.projectedCount,
        "patchIndex",
        "local",
      );
      {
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
      if (model.hasCoverage) {
        vertex.addOutput("vec3f", "groundPosition");
        vertex.setCode(
          vtkWebGPUShaderCache.substitute(
            vertex.getCode(),
            "//VTK::Surface::GroundPosition",
            "output.groundPosition = offset + local;",
          ).result,
        );
        fragment.setCode(
          vtkWebGPUShaderCache.substitute(
            fragment.getCode(),
            "//VTK::Surface::TerrainCoverage",
            `
  let footprintSize = vec2f(textureDimensions(terrainCoverage));
  for (var region = 0u; region < arrayLength(&terrainTransforms) / 4u; region += 1u) {
    let i = region * 4u;
    let originOffset = (surfaceUBO.EyeHigh.xyz - terrainTransforms[i].xyz) +
      (surfaceUBO.EyeLow.xyz - terrainTransforms[i + 1u].xyz);
    let ground = input.groundPosition + originOffset;
    let uv = vec2f(dot(terrainTransforms[i + 2u].xyz, ground),
                   dot(terrainTransforms[i + 3u].xyz, ground)) + vec2f(0.5);
    if (all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0))) {
      if (textureLoad(terrainCoverage, vec2i(uv * footprintSize), i32(region), 0).r > 0.0) {
        discard;
      }
    }
  }
`,
          ).result,
        );
      }
      const layerCount: number = model.rasterTextures.length;
      if (!layerCount) return;
      const substitute = (key: string, code: string) =>
        fragment.setCode(
          vtkWebGPUShaderCache.substitute(fragment.getCode(), key, code).result,
        );
      substitute(
        "//VTK::Surface::RasterGradients",
        `
  let dx = dpdx(input.uv);
  let dy = dpdy(input.uv);
  let axes = vec2f(1.0, select(0.0, 1.0, v >= 0.0 && v <= 1.0));
`,
      );
      substitute(
        "//VTK::Surface::Sample",
        Array.from(
          { length: layerCount },
          (_, layer) => `
fn sampleSurface${layer}(binding: vec4f, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  if (binding.w <= 0.0) { return vec4f(0.0); }
  let address = u32(binding.w) - 1u;
  let coord = binding.xy + uv * binding.z;
  let slice = i32(address % ${RASTER_PAGE_SLOT_STRIDE}u);
  switch(address / ${RASTER_PAGE_SLOT_STRIDE}u) {
    ${Array.from(
      { length: model.rasterTextures[layer].length },
      (_, page) =>
        `case ${page}u: { return textureSampleGrad(surfacePage${layer}_${page}, surfaceSampler, coord, slice, dx * binding.z, dy * binding.z); }`,
    ).join("\n")}
    default: { return vec4f(0.0); }
  }
}`,
        ).join("\n"),
      );
      substitute(
        "//VTK::Surface::Raster",
        `
    let uv = clamp(vec2f(u, cv), vec2f(0.0), vec2f(1.0));
    ${Array.from(
      { length: layerCount },
      (_, layer) => `
    {
      let record = surfacePatches[input.patchIndex];
      let previous = record.images[${layer * 3}];
      let current = record.images[${layer * 3 + 1}];
      let start = record.images[${layer * 3 + 2}].x;
      let t = clamp((surfaceUBO.Time - start) * 4.0, 0.0, 1.0);
      let fresh = sampleSurface${layer}(current, uv, dx * axes, dy * axes);
      var sample = fresh;
      if (t < 1.0) {
        let old = sampleSurface${layer}(previous, uv, dx * axes, dy * axes);
        sample = mix(old, fresh, t);
      }
      computedColor = vec4f(sample.rgb + computedColor.rgb * (1.0 - sample.a), 1.0);
    }`,
    ).join("\n")}`,
      );
    },
  );

  publicAPI.computePipelineHash = () => {
    model.pipelineHash =
      "tiled-surface:" +
      model.rasterTextures
        .map((pages: readonly GPUTexture[]) => pages.length)
        .join(",") +
      ":" +
      model.projectedCount +
      ":" +
      model.hasCoverage;
  };

  publicAPI.opaquePass = (prepass: boolean) => {
    const state: SurfaceDrawState | null = model.renderable.getDrawState();
    if (!prepass || !model.device || !state || state.instanceCount === 0) {
      return;
    }
    if (model.WebGPURenderer.getSelector()) return;
    model.rasterTextures = state.rasterTextures;
    const mask = state.terrainCoverage?.();
    const handle = model.device.getHandle() as GPUDevice;
    model.hasCoverage = !!mask;
    const textures = state.projected?.textures;
    model.projectedCount = textures?.length ?? 0;
    model.additionalBindables = state.rasterTextures.length
      ? [
          ...geometryBindings,
          getSampler(),
          ...state.rasterTextures.flatMap((pages, layer) =>
            pages.map((texture, page) =>
              getRasterBinding(texture, layer, page),
            ),
          ),
        ]
      : geometryBindings;
    if (state.projected && textures?.length)
      model.additionalBindables = [
        ...model.additionalBindables,
        ...projectedBindings.bind(handle, {
          buffer: state.projected.buffer,
          textures,
        }),
      ];
    if (mask) {
      bind(coverageTransforms, mask.transforms);
      model.additionalBindables = [
        ...model.additionalBindables,
        coverageTransforms,
        coverageBinding(mask.texture),
      ];
    }
    bind(clipping, state.clipping);
    bind(indices, state.indices);
    bind(patches, state.patches);
    bind(positions, state.positions);
    bind(uvs, state.uvs);
    const cells = state.segments + 2;
    model.UBO.setArray("ViewRotation", state.viewRotation);
    model.UBO.setArray("EyeHigh", [...state.eyeHigh, 0]);
    model.UBO.setArray("EyeLow", [...state.eyeLow, 0]);
    model.UBO.setValue("Time", state.time);
    model.UBO.setArray("CapColor", [...state.capColor]);
    model.UBO.setValue("Cells", cells);
    model.UBO.setValue(
      "DepthScale",
      state.depth === "backdrop" ? 0.0009765625 : 1,
    );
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
  model.UBO.addEntry("DepthScale", "f32");
  model.UBO.addEntry("CapMode", "u32");
  model.UBO.addEntry("EyeHigh", "vec4<f32>");
  model.UBO.addEntry("EyeLow", "vec4<f32>");
  model.UBO.addEntry("Time", "f32");
  vtkWebGPUTiledSurfaceMapper(publicAPI, model);
};

registerOverride(
  "vtkTiledSurfaceMapper",
  macro.newInstance(
    extendWebGPUSurfaceMapper,
    "vtkWebGPUTiledSurfaceMapper",
  ) as never,
);

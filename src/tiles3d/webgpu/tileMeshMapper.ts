import macro from "@kitware/vtk.js/macros";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkWebGPUActor from "@kitware/vtk.js/Rendering/WebGPU/Actor";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";
import { newStorageArray } from "@kitware/vtk.js/Rendering/WebGPU/Helpers/StorageArray";
import vtkWebGPUBindGroup from "@kitware/vtk.js/Rendering/WebGPU/BindGroup";
import vtkWebGPUShaderCache from "@kitware/vtk.js/Rendering/WebGPU/ShaderCache";
import vtkWebGPUSimpleMapper from "@kitware/vtk.js/Rendering/WebGPU/SimpleMapper";
import vtkWebGPUUniformBuffer from "@kitware/vtk.js/Rendering/WebGPU/UniformBuffer";
import { registerOverride } from "@kitware/vtk.js/Rendering/WebGPU/ViewNodeFactory";

import {
  RANGE_STRUCT_WGSL,
  VERTEX_ATTRIBUTES,
  VERTEX_STRIDE,
  type TileMeshRange,
  type TileMeshStorage,
} from "./tileMeshStorage";

import {
  addProjectionShaders,
  createProjectionBindings,
  type ProjectionDraws,
} from "../../webgpu/projectedImages";
import type { MeshTexturePage } from "./meshTexturePages";
import type { Vec3 } from "../../core/geometry";

export type UntexturedLighting = {
  readonly ambient: number;
  readonly diffuse: number;
  /** View-space direction for the untextured appearance. */
  readonly direction: Vec3;
};

type VtkAPI = Record<string, any>;

export const newTileMeshActor = macro.newInstance(
  (publicAPI: VtkAPI, model: VtkAPI, initialValues = {}) => {
    vtkActor.extend(publicAPI, model, initialValues);
    model.classHierarchy.push("vtkTileMeshActor");
  },
  "vtkTileMeshActor",
);

const newWebGPUTileMeshActor = macro.newInstance(
  (publicAPI: VtkAPI, model: VtkAPI, initialValues = {}) => {
    vtkWebGPUActor.extend(publicAPI, model, initialValues);
    model.classHierarchy.push("vtkWebGPUTileMeshActor");
    const traversable = () =>
      model.renderable?.getNestedVisibility() &&
      !model.WebGPURenderer.getSelector();
    publicAPI.queryPass = (prepass: boolean, pass: VtkAPI) => {
      if (!prepass || !traversable()) return;
      pass.incrementOpaqueActorCount();
      if (model.renderable.getMapper().getStorage()?.hasTranslucent())
        pass.incrementTranslucentActorCount();
    };
    publicAPI.traverseTranslucentPass = (pass: VtkAPI) => {
      if (!traversable()) return;
      publicAPI.apply(pass, true);
      model.children[0]?.traverse(pass);
      publicAPI.apply(pass, false);
    };
  },
  "vtkWebGPUTileMeshActor",
);

registerOverride("vtkTileMeshActor", newWebGPUTileMeshActor);

function vtkTileMeshMapper(publicAPI: VtkAPI, model: VtkAPI) {
  model.classHierarchy.push("vtkTileMeshMapper");
  publicAPI.getBounds = () => {
    const b = model.storage?.bounds();
    return b
      ? [b.min[0], b.max[0], b.min[1], b.max[1], b.min[2], b.max[2]]
      : [-1, 1, -1, 1, -1, 1];
  };
  publicAPI.getIsOpaque = () => true;
}

const extendTileMeshMapper = (
  publicAPI: VtkAPI,
  model: VtkAPI,
  initialValues = {},
) => {
  Object.assign(
    model,
    {
      storage: null,
      shading: "lit",
      ambient: 0,
      diffuse: 1,
      opacity: 1,
      textureBlend: 1,
      untexturedLighting: undefined,
      overlayOrder: 0,
      projected: undefined,
    },
    initialValues,
  );
  vtkMapper.extend(publicAPI, model, initialValues);
  macro.setGet(publicAPI, model, [
    "storage",
    "shading",
    "ambient",
    "diffuse",
    "opacity",
    "textureBlend",
    "untexturedLighting",
    "overlayOrder",
    "projected",
  ]);
  vtkTileMeshMapper(publicAPI, model);
};

export const newTileMeshMapper = macro.newInstance(
  extendTileMeshMapper,
  "vtkTileMeshMapper",
);

const vertexShader = `
//VTK::Renderer::Dec
//VTK::Mapper::Dec
//VTK::TileMesh::Dec
//VTK::ProjectedImage::Dec
//VTK::IOStructs::Dec

@vertex fn main(
//VTK::IOStructs::Input
)
//VTK::IOStructs::Output
{
  var output: vertexOutput;
  let r = tileRanges[input.rangeId];
  let local = vec3f(dot(r.rot0.xyz, vertexMC), dot(r.rot1.xyz, vertexMC), dot(r.rot2.xyz, vertexMC));
  let offsetHi = r.originHi.xyz - tileMeshUBO.CenterHi.xyz;
  let offsetLo = r.originLo.xyz - tileMeshUBO.CenterLo.xyz;
  let positionSC = local + (offsetHi + offsetLo);
  output.Position = rendererUBO.SCPCMatrix * vec4f(positionSC, 1.0);
  // With perspective reversed Z, scaling clip depth applies a relative distance bias.
  output.Position.z = min(output.Position.w, output.Position.z * (1.0 + tileMeshUBO.Appearance.z));
  let n = vec3f(dot(r.rot0.xyz, normalMC.xyz), dot(r.rot1.xyz, normalMC.xyz), dot(r.rot2.xyz, normalMC.xyz));
  output.normalVC = (rendererUBO.WCVCNormals * vec4f(n, 0.0)).xyz;
  output.color = r.color * rgbaMC;
  output.fade = r.originHi.w;
  output.imageLayer = r.originLo.w;
  output.material = r.material;
  output.uv = tcoordMC;
  //VTK::ProjectedImage::Position
  return output;
}
`;

const fragmentShader = `
//VTK::Renderer::Dec
//VTK::Mapper::Dec
//VTK::TileMesh::Dec
//VTK::ProjectedImage::Dec
//VTK::RenderEncoder::Dec
//VTK::IOStructs::Dec

@fragment fn main(
//VTK::IOStructs::Input
)
//VTK::IOStructs::Output
{
  var output: fragmentOutput;
  let uvDx = dpdx(input.uv);
  let uvDy = dpdy(input.uv);
  // Ordered dither keeps parent and child coverage complementary.
  let bayer = array<u32, 16>(0u, 8u, 2u, 10u, 12u, 4u, 14u, 6u, 3u, 11u, 1u, 9u, 15u, 7u, 13u, 5u);
  let pixel = vec2u(input.Position.xy);
  let threshold = (f32(bayer[(pixel.y & 3u) * 4u + (pixel.x & 3u)]) + 0.5) / 16.0;
  if ((input.fade >= 0.0 && threshold >= input.fade) || (input.fade < 0.0 && threshold < 1.0 + input.fade)) {
    discard;
  }
  var computedColor = input.color;
  if (input.imageLayer >= 0.0) {
    computedColor *= textureSampleGrad(meshTexture, meshSampler, input.uv, i32(input.imageLayer), uvDx, uvDy);
  }
  if (input.material.w < 0.5 && !input.frontFacing) { discard; }
  if (input.material.z > 0.5) { computedColor.a = 1.0; }
  if (input.material.x >= 0.0 && computedColor.a < input.material.x) { discard; }
  if (input.material.x >= 0.0) { computedColor.a = 1.0; }
  var materialLight = 1.0;
  if (tileMeshUBO.Shading.z < 0.5 && input.material.y < 0.5) {
    // Head light, diffuse only.
    let n = normalize(input.normalVC);
    let nz = select(-n.z, n.z, input.frontFacing);
    materialLight = tileMeshUBO.Shading.x + tileMeshUBO.Shading.y * max(0.0, nz);
  }
  let textured = computedColor.rgb * materialLight;
  var baseColor = input.color.rgb * materialLight;
  let direction = tileMeshUBO.UntexturedLight.xyz;
  if (tileMeshUBO.Appearance.y < 1.0 && any(direction != vec3f(0.0))) {
    let angle = abs(dot(normalize(input.normalVC), direction));
    baseColor = vec3f(tileMeshUBO.Appearance.w + tileMeshUBO.UntexturedLight.w * angle);
  }
  computedColor = vec4f(mix(baseColor, textured, tileMeshUBO.Appearance.y), computedColor.a);
  computedColor.a *= tileMeshUBO.Appearance.x;
  if (computedColor.a <= 0.0) { discard; }
  //VTK::ProjectedImage::Blend
  //VTK::RenderEncoder::Impl
  return output;
}
`;

// VertexInput only needs the layout to write the shader inputs and the
// pipeline's vertex state; the slab buffers are bound in draw().
const slabLayout = {
  getArrayInformation: () =>
    VERTEX_ATTRIBUTES.map(({ offset, format }) => ({ offset, format })),
  getStrideInBytes: () => VERTEX_STRIDE,
  getHandle: () => null,
  getSourceTime: () => 0,
};

function vtkWebGPUTileMeshMapper(publicAPI: VtkAPI, model: VtkAPI) {
  model.classHierarchy.push("vtkWebGPUTileMeshMapper");

  const ranges = newStorageArray("tileRanges", "TileRange");
  const projectedBindings = createProjectionBindings();
  let projection: ProjectionDraws | undefined;
  let rangeTable: GPUBuffer | undefined;
  let centerTime = -1;
  let shadingKey = "";
  const centerHi = new Float32Array(4);
  const centerLo = new Float32Array(4);
  const shading = new Float32Array(4);
  const appearance = new Float32Array(4);

  model.vertexInput.addBuffer(
    slabLayout,
    VERTEX_ATTRIBUTES.map((a) => a.name),
  );
  model.pipelineHash = "tile-mesh-v1";
  const byPage = new WeakMap<
    MeshTexturePage,
    {
      bindings: object[];
      group: ReturnType<typeof vtkWebGPUBindGroup.newInstance>;
    }
  >();
  let bindingsFor = byPage;
  const bindingTime = { getMTime: () => 0 };
  const material = (page: MeshTexturePage) => {
    const cached = bindingsFor.get(page);
    if (cached) return cached;
    const view = page.texture.createView({ dimension: "2d-array" });
    const visibility = GPUShaderStage.FRAGMENT;
    const sampler = {
      getBindGroupLayoutEntry: () => ({
        visibility,
        sampler: { type: "filtering" },
      }),
      getBindGroupEntry: () => ({ resource: page.sampler }),
      getBindGroupTime: () => bindingTime,
      getShaderCode: (binding: number, group: number) =>
        "@binding(" +
        binding +
        ") @group(" +
        group +
        ") var meshSampler: sampler;",
    };
    const texture = {
      getBindGroupLayoutEntry: () => ({
        visibility,
        texture: { sampleType: "float", viewDimension: "2d-array" },
      }),
      getBindGroupEntry: () => ({ resource: view }),
      getBindGroupTime: () => bindingTime,
      getShaderCode: (binding: number, group: number) =>
        "@binding(" +
        binding +
        ") @group(" +
        group +
        ") var meshTexture: texture_2d_array<f32>;",
    };
    const bindings = [
      ranges,
      model.UBO,
      sampler,
      texture,
      ...(projection
        ? projectedBindings.bind(model.device.getHandle(), projection)
        : []),
    ];
    const group = vtkWebGPUBindGroup.newInstance({ label: "mapperBG" });
    group.setBindables(bindings as never);
    const value = { bindings, group };
    bindingsFor.set(page, value);
    return value;
  };
  publicAPI.getBindables = () =>
    material((model.storage as TileMeshStorage).defaultPage()).bindings;
  publicAPI.computePipelineHash = () => {};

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
    "replaceShaderTileMesh",
    (_hash: string, pipeline: VtkAPI) => {
      const vertex = pipeline.getShaderDescription("vertex");
      const fragment = pipeline.getShaderDescription("fragment");
      addProjectionShaders(
        { vertex, fragment },
        projection?.textures.length ?? 0,
        "input.rangeId",
        "local",
      );
      vertex.addBuiltinInput("u32", "@builtin(instance_index) rangeId");
      vertex.addBuiltinOutput("vec4<f32>", "@builtin(position) Position");
      vertex.addOutput("vec3<f32>", "normalVC");
      vertex.addOutput("vec4<f32>", "color");
      vertex.addOutput("f32", "fade", "flat");
      vertex.addOutput("f32", "imageLayer", "flat");
      vertex.addOutput("vec4<f32>", "material", "flat");
      vertex.addOutput("vec2<f32>", "uv");
      pipeline
        .getShaderDescription("fragment")
        .addBuiltinInput("vec4<f32>", "@builtin(position) Position");
      for (const stage of [vertex, pipeline.getShaderDescription("fragment")]) {
        stage.setCode(
          vtkWebGPUShaderCache.substitute(
            stage.getCode(),
            "//VTK::TileMesh::Dec",
            RANGE_STRUCT_WGSL,
          ).result,
        );
      }
    },
  );

  // Only the mapper uniform can change here: the stabilized center (on a
  // recentre) and the shading constants.
  const updateUniform = () => {
    const time = model.WebGPURenderer.getStabilizedTime();
    const renderable = model.renderable;
    const untextured = renderable.getUntexturedLighting() as
      | UntexturedLighting
      | undefined;
    const key = [
      renderable.getShading(),
      renderable.getAmbient(),
      renderable.getDiffuse(),
      renderable.getOpacity(),
      renderable.getTextureBlend(),
      renderable.getOverlayOrder(),
      untextured?.direction,
      untextured?.ambient,
      untextured?.diffuse,
    ].join(":");
    if (time === centerTime && key === shadingKey) return;
    if (time !== centerTime) {
      const c = model.WebGPURenderer.getStabilizedCenterByReference();
      for (let a = 0; a < 3; a++) {
        centerHi[a] = Math.fround(c[a]);
        centerLo[a] = c[a] - centerHi[a]!;
      }
      model.UBO.setArray("CenterHi", centerHi);
      model.UBO.setArray("CenterLo", centerLo);
      centerTime = time;
    }
    if (key !== shadingKey) {
      shading[0] = renderable.getAmbient();
      shading[1] = renderable.getDiffuse();
      shading[2] = renderable.getShading() === "lit" ? 0 : 1;
      model.UBO.setArray("Shading", shading);
      appearance[0] = renderable.getOpacity();
      appearance[1] = renderable.getTextureBlend();
      const order = renderable.getOverlayOrder();
      appearance[2] = (0.0001 * order) / (1 + order);
      appearance[3] = untextured?.ambient ?? 0;
      model.UBO.setArray("Appearance", appearance);
      model.UBO.setArray(
        "UntexturedLight",
        untextured
          ? [...untextured.direction, untextured.diffuse]
          : [0, 0, 0, 0],
      );
      shadingKey = key;
    }
    model.UBO.sendIfNeeded(model.device);
  };

  const pass = (prepass: boolean, translucent: boolean) => {
    if (!prepass || !model.device) return;
    const storage = model.renderable.getStorage() as TileMeshStorage | null;
    if (!storage) return;
    if (model.WebGPURenderer.getSelector()) return;
    model.storage = storage;
    const table = storage.table();
    if (table !== rangeTable) {
      rangeTable = table;
      bindingsFor = new WeakMap();
      ranges.setBuffer({ getHandle: () => table } as never);
    }
    const next = model.renderable.getProjected() as ProjectionDraws | undefined;
    if (
      projection?.buffer !== next?.buffer ||
      projection?.textures.length !== next?.textures.length ||
      projection?.textures.some((texture, i) => texture !== next?.textures[i])
    ) {
      projection = next;
      bindingsFor = new WeakMap();
      model.pipelineHash = "tile-mesh-v1:" + (projection?.textures.length ?? 0);
    }
    updateUniform();
    const encoder = model.WebGPURenderer.getRenderEncoder();
    publicAPI.prepareToDraw(encoder);
    encoder.registerDrawCallback(
      model.pipeline,
      translucent ? drawTranslucent : drawOpaque,
    );
  };

  const superRelease = publicAPI.releaseGraphicsResources;
  publicAPI.releaseGraphicsResources = () => {
    superRelease();
    rangeTable = undefined;
    projection = undefined;
    projectedBindings.reset();
    bindingsFor = new WeakMap();
    centerTime = -1;
    shadingKey = "";
  };

  const drawRange = (encoder: VtkAPI, range: TileMeshRange) => {
    encoder.drawIndexed(
      range.index.count,
      1,
      range.index.start,
      range.vertex.start,
      range.id,
    );
  };
  const draw = (encoder: VtkAPI, translucent: boolean) => {
    const storage = model.storage as TileMeshStorage;
    model.WebGPURenderer.bindUBO(encoder);
    let previous: MeshTexturePage | undefined;
    for (const slab of storage.slabs()) {
      if (translucent ? !slab.translucent.length : !slab.opaque.size) continue;
      encoder.setVertexBuffer(0, slab.vertex);
      encoder.setIndexBuffer(slab.index, "uint32");
      if (translucent) {
        for (const range of slab.translucent) {
          const page = range.image?.page ?? storage.defaultPage();
          if (page !== previous)
            encoder.activateBindGroup(material(page).group);
          previous = page;
          drawRange(encoder, range);
        }
      } else {
        for (const [page, ranges] of slab.opaque) {
          if (page !== previous)
            encoder.activateBindGroup(material(page).group);
          previous = page;
          for (const range of ranges) drawRange(encoder, range);
        }
      }
    }
  };
  const drawOpaque = (encoder: VtkAPI) => draw(encoder, false);
  const drawTranslucent = (encoder: VtkAPI) => draw(encoder, true);
  publicAPI.opaquePass = (prepass: boolean) => pass(prepass, false);
  publicAPI.translucentPass = (prepass: boolean) => pass(prepass, true);
}

const extendWebGPUTileMeshMapper = (
  publicAPI: VtkAPI,
  model: VtkAPI,
  initialValues = {},
) => {
  vtkWebGPUSimpleMapper.extend(publicAPI, model, {
    vertexShaderTemplate: vertexShader,
    fragmentShaderTemplate: fragmentShader,
    topology: "triangle-list",
    ...initialValues,
  });
  model.UBO = vtkWebGPUUniformBuffer.newInstance({ label: "tileMeshUBO" });
  model.UBO.addEntry("CenterHi", "vec4<f32>");
  model.UBO.addEntry("CenterLo", "vec4<f32>");
  model.UBO.addEntry("Shading", "vec4<f32>");
  model.UBO.addEntry("Appearance", "vec4<f32>");
  model.UBO.addEntry("UntexturedLight", "vec4<f32>");
  vtkWebGPUTileMeshMapper(publicAPI, model);
};

const newWebGPUTileMeshMapper = macro.newInstance(
  extendWebGPUTileMeshMapper,
  "vtkWebGPUTileMeshMapper",
);

registerOverride("vtkTileMeshMapper", newWebGPUTileMeshMapper);

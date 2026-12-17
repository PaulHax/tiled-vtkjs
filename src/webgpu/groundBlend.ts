import type vtkWebGPUForwardPass from "@kitware/vtk.js/Rendering/WebGPU/ForwardPass";
import type vtkWebGPURenderWindow from "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import type { RenderLayer } from "../core/renderLayer";
import { renderPipelineNow } from "./renderPipelines";

const shader = `
@group(0) @binding(0) var previous: texture_2d<f32>;

@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  return textureLoad(previous, vec2i(pixel.xy), 0);
}
`;

function createTarget(
  device: GPUDevice,
  { width, height, format }: GPUTexture,
) {
  const pipeline = renderPipelineNow(device, "ground-blend:" + format, () => {
    const module = device.createShaderModule({ code: shader });
    const component: GPUBlendComponent = {
      srcFactor: "constant",
      dstFactor: "one-minus-constant",
    };
    return {
      label: "ground blend",
      layout: "auto",
      vertex: { module, entryPoint: "vertex" },
      fragment: {
        module,
        entryPoint: "fragment",
        targets: [{ format, blend: { color: component, alpha: component } }],
      },
    };
  });
  const texture = device.createTexture({
    label: "ground blend",
    size: [width, height],
    format,
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: texture.createView() }],
  });
  return { device, texture, pipeline, group };
}

/**
 * Blend complete views with and without the ground. Both use the same opaque
 * depth, lighting and translucent pipeline rules. Foreground fragments agree
 * between the views and a terrain edge contributes once even at tile joins.
 */
export function createGroundBlend(
  forward: vtkWebGPUForwardPass,
  layers: readonly RenderLayer[],
) {
  let target: ReturnType<typeof createTarget> | undefined;
  const release = () => {
    target?.texture.destroy();
    target = undefined;
  };
  return {
    releaseGraphicsResources() {
      release();
      forward.releaseGraphicsResources();
    },
    traverse(view: vtkWebGPURenderWindow) {
      const fading = layers.flatMap(({ groundBlend: ground }) =>
        ground && ground.opacity > 0 && ground.opacity < 1 ? [ground] : [],
      );
      if (!fading.length) {
        release();
        forward.traverse(view);
        return;
      }
      try {
        for (const ground of fading) ground.setExcluded(true);
        forward.traverse(view);
        const device = view.getDevice()?.getHandle();
        const encoder = view.getCommandEncoder();
        if (!device || !encoder) return;
        const canvas = view.getCurrentTexture();
        if (
          target?.device !== device ||
          target.texture.width !== canvas.width ||
          target.texture.height !== canvas.height ||
          target.texture.format !== canvas.format
        ) {
          release();
          target = createTarget(device, canvas);
        }
        // Forward traversal begins by building the view graph and allocating
        // the frame encoder. Reuse both for subsequent draws of this frame.
        const replay = Object.create(view, { traverse: { value: () => {} } });
        const levels = [...new Set(fading.map((g) => g.opacity))].sort(
          (a, b) => b - a,
        );
        for (const [i, level] of levels.entries()) {
          encoder.copyTextureToTexture(
            { texture: canvas },
            { texture: target.texture },
            [canvas.width, canvas.height],
          );
          for (const ground of fading)
            if (ground.opacity === level) ground.setExcluded(false);
          forward.traverse(replay);
          // Integrate the coverage intervals, leaving full terrain depth
          // available to the overlay pass. A single globe has one interval.
          const weight = (1 - level) / (1 - (levels[i + 1] ?? 0));
          const pass = encoder.beginRenderPass({
            label: "ground blend",
            colorAttachments: [
              { view: canvas.createView(), loadOp: "load", storeOp: "store" },
            ],
          });
          pass.setPipeline(target.pipeline);
          pass.setBindGroup(0, target.group);
          pass.setBlendConstant([weight, weight, weight, weight]);
          pass.draw(3);
          pass.end();
        }
      } finally {
        for (const ground of fading) ground.setExcluded(false);
      }
    },
  };
}

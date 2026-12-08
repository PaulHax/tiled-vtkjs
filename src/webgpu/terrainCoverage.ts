import type { SceneCamera } from "../core/sceneCamera";

export type TerrainCoverageDraw = (
  pass: GPURenderPassEncoder,
  camera: SceneCamera,
  device: GPUDevice,
) => void;

type Viewport = {
  lowerLeftU: number;
  lowerLeftV: number;
  usize: number;
  vsize: number;
};

export function createTerrainCoverage() {
  const sources = new Map<TerrainCoverageDraw, () => boolean>();
  let texture: GPUTexture | undefined;
  let deviceSeen: GPUDevice | undefined;
  let view: GPUTextureView | undefined;
  let camera: SceneCamera | undefined;
  let current: GPUTexture | undefined;

  const release = () => {
    texture?.destroy();
    texture = undefined;
    view = undefined;
    current = undefined;
    deviceSeen = undefined;
  };

  return {
    add(draw: TerrainCoverageDraw, visible: () => boolean) {
      sources.set(draw, visible);
      return () => sources.delete(draw);
    },
    viewTexture: () => current,
    setCamera(next: SceneCamera) {
      camera = next;
      current = undefined;
    },
    encode(
      device: GPUDevice,
      encoder: GPUCommandEncoder,
      size: readonly [number, number],
      viewport: Viewport,
    ) {
      if (!camera || !size[0] || !size[1]) return;
      const visible = [...sources].filter(([, draws]) => draws());
      if (!visible.length) return;
      if (
        deviceSeen !== device ||
        texture?.width !== size[0] ||
        texture.height !== size[1]
      ) {
        release();
        deviceSeen = device;
        texture = device.createTexture({
          label: "terrain coverage",
          format: "r8unorm",
          size: { width: size[0], height: size[1] },
          usage:
            GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        view = texture.createView();
      }
      const pass = encoder.beginRenderPass({
        label: "terrain coverage",
        colorAttachments: [
          {
            view: view!,
            loadOp: "clear",
            storeOp: "store",
            clearValue: [0, 0, 0, 0],
          },
        ],
      });
      const {
        lowerLeftU: x,
        lowerLeftV: y,
        usize: width,
        vsize: height,
      } = viewport;
      pass.setViewport(x, y, width, height, 0, 1);
      pass.setScissorRect(x, y, width, height);
      try {
        for (const [draw] of visible) draw(pass, camera, device);
        current = texture;
      } finally {
        pass.end();
      }
    },
    bytes: () => (texture ? texture.width * texture.height : 0),
    release,
  };
}

import "@kitware/vtk.js/Rendering/WebGPU/Profiles/Geometry";
// Registers the "WebGPU" view constructor; the profile only registers nodes.
import "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";

import type { RenderLayer } from "../core/renderLayer";
import type { SceneCamera } from "../core/sceneCamera";
import {
  createSubmissionScheduler,
  type SubmissionScheduler,
} from "../core/submissionScheduler";

export type SceneHostOptions = {
  readonly container: HTMLElement;
  readonly background?: readonly [number, number, number];
  readonly maxUploadBytesPerFrame?: number;
};

export type FrameReport = {
  readonly frame: number;
  readonly uploadsPending: boolean;
  readonly residentBytes: number;
};

export type SceneHost = {
  readonly renderer: ReturnType<typeof vtkRenderer.newInstance>;
  readonly submissions: SubmissionScheduler;
  device(): GPUDevice | null;
  addLayer(layer: RenderLayer): void;
  removeLayer(layer: RenderLayer): void;
  setCamera(camera: SceneCamera): void;
  /** Prepares layers, drains one upload slice, renders, and waits for the GPU. */
  renderFrame(): Promise<FrameReport>;
  adapterInfo(): Promise<Record<string, unknown> | null>;
  dispose(): void;
};

type Api = Record<string, any>;

const RAD_TO_DEG = 180 / Math.PI;

export const createSceneHost = (options: SceneHostOptions): SceneHost => {
  const renderWindow = vtkRenderWindow.newInstance();
  const renderer = vtkRenderer.newInstance({
    background: [...(options.background ?? [0, 0, 0])],
  });
  renderWindow.addRenderer(renderer);
  const view = renderWindow.newAPISpecificView("WebGPU") as unknown as Api;
  view.setContainer(options.container);
  renderWindow.addView(view as never);
  const layers: RenderLayer[] = [];
  let camera: SceneCamera | undefined;
  let frame = 0;
  let deviceSeen: GPUDevice | null = null;

  const submissions = createSubmissionScheduler({
    scheduleRender: () => {},
    maxBytesPerFrame: options.maxUploadBytesPerFrame,
  });

  const resize = () => {
    const { width, height } = options.container.getBoundingClientRect();
    const dpr = camera?.devicePixelRatio ?? window.devicePixelRatio ?? 1;
    view.setSize(Math.round(width * dpr), Math.round(height * dpr));
  };

  const device = (): GPUDevice | null =>
    view.getInitialized() ? (view.getDevice()?.getHandle() ?? null) : null;

  const initialize = () =>
    new Promise<void>((resolve) => {
      if (view.getInitialized()) {
        resolve();
        return;
      }
      const subscription = view.onInitialized(() => {
        subscription.unsubscribe();
        resolve();
      });
      resize();
      renderWindow.render();
    });

  const applyCamera = (c: SceneCamera) => {
    const vtkCamera = renderer.getActiveCamera();
    const [x, y, z] = c.eye;
    vtkCamera.setPosition(x, y, z);
    vtkCamera.setFocalPoint(
      x + c.forward[0],
      y + c.forward[1],
      z + c.forward[2],
    );
    vtkCamera.setViewUp(c.up[0], c.up[1], c.up[2]);
    vtkCamera.setViewAngle(c.verticalFov * RAD_TO_DEG);
    // WebGPU's perspective has no far plane, so far only feeds vtk.js's
    // stabilized center, placed halfway between near and far and moved once
    // it drifts 20 clipping ranges away. A far of twice the near plane keeps
    // that center within centimeters of the eye, which gives stock mappers
    // camera-relative precision too.
    vtkCamera.setClippingRange(c.near, 2 * c.near);
  };

  return {
    renderer,
    submissions,
    device,
    addLayer(layer) {
      layers.push(layer);
      layers.sort((a, b) => passOrder(a.pass) - passOrder(b.pass));
    },
    removeLayer(layer) {
      const index = layers.indexOf(layer);
      if (index >= 0) layers.splice(index, 1);
    },
    setCamera(next) {
      camera = next;
    },
    async renderFrame() {
      if (!camera) throw new Error("set a camera before rendering");
      await initialize();
      resize();
      const current = device();
      if (current !== deviceSeen) {
        if (deviceSeen)
          for (const layer of layers) layer.releaseGraphicsResources();
        deviceSeen = current;
      }
      frame += 1;
      const context = { camera, frame };
      for (const layer of layers) layer.prepare(context);
      submissions.prepareFrame(frame, true);
      for (const layer of layers) layer.commit(context);
      applyCamera(camera);
      renderWindow.render();
      await current?.queue.onSubmittedWorkDone();
      return {
        frame,
        uploadsPending: submissions.hasPending(),
        residentBytes: layers.reduce(
          (sum, layer) => sum + layer.residentBytes(),
          0,
        ),
      };
    },
    async adapterInfo() {
      const current = device();
      if (!current) return null;
      const info = (current as GPUDevice & { adapterInfo?: GPUAdapterInfo })
        .adapterInfo;
      return {
        vendor: info?.vendor,
        architecture: info?.architecture,
        description: info?.description,
        limits: {
          maxStorageBufferBindingSize:
            current.limits.maxStorageBufferBindingSize,
          maxBufferSize: current.limits.maxBufferSize,
        },
      };
    },
    dispose() {
      for (const layer of layers) layer.dispose();
      layers.length = 0;
      submissions.dispose();
      renderWindow.delete();
      view.delete();
    },
  };
};

const PASS_ORDER = ["ground", "opaque", "alphaMask", "translucent", "splat"];
const passOrder = (pass: string) => PASS_ORDER.indexOf(pass);

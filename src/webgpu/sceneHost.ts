import "@kitware/vtk.js/Rendering/WebGPU/Profiles/Geometry";
// Registers the "WebGPU" view constructor; the profile only registers nodes.
import "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkWebGPUConfiguration from "@kitware/vtk.js/Rendering/WebGPU/Configuration";
import vtkWebGPUForwardPass from "@kitware/vtk.js/Rendering/WebGPU/ForwardPass";
import vtkWebGPUSourceOverTranslucentPass from "@kitware/vtk.js/Rendering/WebGPU/SourceOverTranslucentPass";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";

import type { CameraView } from "../core/camera";
import { multiply } from "../core/mat4";
import { createMemoryPool, type MemoryPool } from "../core/memoryPool";
import type { RenderLayer } from "../core/renderLayer";
import {
  projectionMatrix,
  viewRotationMatrix,
  type SceneCamera,
} from "../core/sceneCamera";
import type {
  SceneStreamedMember,
  SceneWorkMember,
  StreamedMemberContext,
} from "../core/streamedMember";
import {
  createStreamedSceneCoordinator,
  type AdaptiveQualityTargets,
  type StreamedMemberRegistrationOptions,
  type StreamedWorkRegistration,
} from "../core/streamedSceneCoordinator";
import type { SubmissionScheduler } from "../core/submissionScheduler";

export type SceneHostOptions = {
  readonly container: HTMLElement;
  readonly background?: readonly [number, number, number];
  /** Use traversal order across translucent actors and depth-test against opaque geometry. */
  readonly translucency?: "source-over";
  readonly maxUploadBytesPerFrame?: number;
  /** Per-view upload slice during explicit interaction or sustained camera motion. */
  readonly maxUploadBytesPerInteractionFrame?: number;
  readonly memory?: MemoryPool;
  readonly scheduleRender?: () => void;
  /**
   * Observe the first animation tick after GPU completion. Supplying this
   * enables the governor to request paints through scheduleRender until the
   * adaptive quality settles. The interval is null on the first tick after
   * idle or a visibility change. The timestamp represents a browser paint
   * opportunity.
   */
  readonly onFrameCadence?: (
    timestamp: number,
    intervalMs: number | null,
  ) => void;
};

export type FrameReport = {
  readonly frame: number;
  readonly uploadsPending: boolean;
  readonly residentBytes: number;
  /** Managed transfer work submitted in this frame. */
  readonly managedUploadBytes: number;
  readonly cpuPrepareMs: number;
  readonly cpuSubmitMs: number;
  /** Queue wait including all work submitted before completion. */
  readonly queueWaitMs: number;
};

export type SceneHost = {
  readonly renderer: ReturnType<typeof vtkRenderer.newInstance>;
  readonly submissions: SubmissionScheduler;
  readonly memory: MemoryPool;
  device(): GPUDevice | null;
  webGpuDevice(): vtkWebGPUDevice | null;
  memberContext(): StreamedMemberContext;
  diagnostics(): ReturnType<
    ReturnType<typeof createStreamedSceneCoordinator>["stats"]
  >;
  /** Register source work whose actors are drawn by the underlying renderer. */
  addActorMember(
    member: SceneWorkMember,
    options?: StreamedMemberRegistrationOptions,
  ): StreamedWorkRegistration;
  addMember<DrawSet>(
    member: SceneStreamedMember<DrawSet>,
    layer: RenderLayer,
    publish: (drawSet: DrawSet) => void,
    options?: StreamedMemberRegistrationOptions,
  ): StreamedWorkRegistration;
  addLayer(layer: RenderLayer): void;
  removeLayer(layer: RenderLayer): void;
  setCamera(camera: SceneCamera): void;
  setQualityTargets(targets: AdaptiveQualityTargets): void;
  beginInteraction(): void;
  endInteraction(): void;
  /** Replace this view's device at the next frame without resetting its members. */
  requestDeviceReset(): void;
  /** Prepares layers, drains one upload slice, renders, and waits for the GPU. */
  renderFrame(): Promise<FrameReport>;
  /** Read the resolved color attachment after rendering a frame. */
  readColorPixels(): Promise<ImageData>;
  adapterInfo(): Promise<Record<string, unknown> | null>;
  dispose(): void;
};

type Api = Record<string, any>;

const MAX_FRAME_START_GAP_MS = 80;

const movementView = (camera: SceneCamera): CameraView => {
  const {
    fy,
    viewport: [, , width, height],
  } = camera.projection;
  return {
    viewProj: multiply(projectionMatrix(camera), viewRotationMatrix(camera)),
    position: camera.eye,
    viewportWidthCssPx: width,
    viewportHeightCssPx: height,
    projection: "perspective",
    fovY: 2 * Math.atan(height / (2 * fy)),
  };
};

export const createSceneHost = (options: SceneHostOptions): SceneHost => {
  const renderWindow = vtkRenderWindow.newInstance();
  const renderer = vtkRenderer.newInstance({
    background: [...(options.background ?? [0, 0, 0])],
  });
  renderWindow.addRenderer(renderer);
  const configuration = vtkWebGPUConfiguration.newInstance();
  let view: Api;
  let deviceLoss: { unsubscribe(): void };
  let deleteTranslucentPass: (() => void) | undefined;
  const layers: RenderLayer[] = [];
  const members = new Map<
    RenderLayer,
    {
      readonly setCamera: (camera: SceneCamera) => void;
      readonly publish: () => void;
      readonly registration: StreamedWorkRegistration;
    }
  >();
  const actorMembers = new Map<SceneWorkMember, StreamedWorkRegistration>();
  let camera: SceneCamera | undefined;
  let frame = 0;
  let deviceSeen: GPUDevice | null = null;
  let resetRequested = false;

  const memory = options.memory ?? createMemoryPool();
  const scheduleRender = options.scheduleRender ?? (() => {});
  const coordinator = createStreamedSceneCoordinator({
    memory,
    scheduleRender,
    maxUploadBytesPerFrame: options.maxUploadBytesPerFrame,
    maxUploadBytesPerInteractionFrame:
      options.maxUploadBytesPerInteractionFrame,
  });
  const { submissions } = coordinator;
  const onFrameCadence = options.onFrameCadence;
  let previousPaintAt: number | null = null;
  let previousCadenceCamera: SceneCamera | undefined;
  let cadenceCallback = 0;
  let visibilityEpoch = 0;
  const resetCadence = () => {
    previousPaintAt = null;
    visibilityEpoch += 1;
  };
  if (onFrameCadence)
    document.addEventListener("visibilitychange", resetCadence);

  const reportCadence = (startedAt: number, workMs: number, epoch: number) => {
    if (!onFrameCadence || document.hidden || epoch !== visibilityEpoch) return;
    cancelAnimationFrame(cadenceCallback);
    cadenceCallback = requestAnimationFrame((paintAt) => {
      cadenceCallback = 0;
      if (document.hidden || epoch !== visibilityEpoch) return;
      // A gap before work starts is idle. Work already underway can occupy
      // several refreshes and still belongs to the cadence measurement.
      const intervalMs =
        previousPaintAt !== null &&
        startedAt - previousPaintAt <= MAX_FRAME_START_GAP_MS &&
        paintAt > previousPaintAt
          ? paintAt - previousPaintAt
          : null;
      previousPaintAt = paintAt;
      if (intervalMs !== null) {
        coordinator.recordHostFrame({
          hostFrameMs: intervalMs,
          frameStartedAt: startedAt,
          vtkFrameMs: workMs,
          now: paintAt,
        });
      }
      onFrameCadence(paintAt, intervalMs);
      if (coordinator.needsFrame()) scheduleRender();
    });
  };

  const addLayer = (layer: RenderLayer) => {
    if (layers.includes(layer)) return;
    layers.push(layer);
    layers.sort((a, b) => passOrder(a.pass) - passOrder(b.pass));
  };
  const removeLayer = (layer: RenderLayer) => {
    const index = layers.indexOf(layer);
    if (index < 0) return;
    layers.splice(index, 1);
    const member = members.get(layer);
    members.delete(layer);
    member?.registration.release();
    layer.dispose();
    scheduleRender();
  };

  const resize = () => {
    const { width, height } = options.container.getBoundingClientRect();
    const dpr = camera?.devicePixelRatio ?? window.devicePixelRatio ?? 1;
    view.setSize(Math.round(width * dpr), Math.round(height * dpr));
  };

  const webGpuDevice = (): vtkWebGPUDevice | null =>
    view.getInitialized() ? (view.getDevice() ?? null) : null;
  const device = (): GPUDevice | null => webGpuDevice()?.getHandle() ?? null;

  const initialize = async () => {
    if (view.getInitialized()) return;
    if (!(await configuration.initialize())) {
      throw new Error("WebGPU is unavailable. A WebGPU device is required.");
    }
    if (view.getInitialized()) return;
    resize();
    await new Promise<void>((resolve) => {
      const subscription = view.onInitialized(() => {
        subscription.unsubscribe();
        resolve();
      });
      view.initialize();
    });
  };

  const releaseLayers = () => {
    for (const layer of layers) layer.releaseGraphicsResources();
    deviceSeen = null;
  };
  const attachView = () => {
    view = renderWindow.newAPISpecificView("WebGPU") as unknown as Api;
    view.setWebGPUConfiguration(configuration);
    if (options.translucency === "source-over") {
      const translucentPass = vtkWebGPUSourceOverTranslucentPass.newInstance();
      const forward = vtkWebGPUForwardPass.newInstance({ translucentPass });
      view.setRenderPasses([forward]);
      deleteTranslucentPass = () => {
        forward.delete();
        translucentPass.delete();
      };
    }
    view.setContainer(options.container);
    renderWindow.addView(view as never);
    deviceLoss = view.onDeviceLost(
      ({ recoverable }: { recoverable: boolean }) => {
        releaseLayers();
        if (recoverable) {
          resetRequested = true;
          scheduleRender();
        }
      },
    );
  };

  const detachView = () => {
    deviceLoss.unsubscribe();
    renderWindow.removeView(view as never);
    view.releaseGraphicsResources();
    view.setContainer(null);
    view.delete();
    deleteTranslucentPass?.();
    deleteTranslucentPass = undefined;
  };
  attachView();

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
    const [width, height] = c.viewportCssPx;
    const [left, top, imageWidth, imageHeight] = c.projection.viewport;
    renderer.setViewport(
      left / width,
      1 - (top + imageHeight) / height,
      (left + imageWidth) / width,
      1 - top / height,
    );

    // vtk.js accepts an explicit matrix in GL clip space and remaps its depth
    // to reversed Z. Convert the infinite projection's depth row back for it.
    const projection = projectionMatrix(c);
    projection[10] = -1;
    projection[14] = -2 * c.near;
    vtkCamera.setExplicitProjectionMatrix(projection);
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
    memory,
    device,
    webGpuDevice,
    memberContext: () => ({
      ...coordinator.workContext(),
      renderer,
      submissions,
      devicePixelRatio: camera?.devicePixelRatio ?? window.devicePixelRatio,
    }),
    addActorMember(member, registrationOptions) {
      if (actorMembers.has(member))
        throw new Error("actor member is already registered");
      const registration = coordinator.registerWork(
        member,
        registrationOptions,
      );
      actorMembers.set(member, registration);
      scheduleRender();
      return {
        ...registration,
        setActive(active) {
          registration.setActive(active);
          scheduleRender();
        },
        release() {
          actorMembers.delete(member);
          registration.release();
          scheduleRender();
        },
      };
    },
    addLayer,
    removeLayer,
    addMember(member, layer, publish, registrationOptions) {
      if (members.has(layer))
        throw new Error("render layer already has a member");
      const registration = coordinator.registerWork(
        member,
        registrationOptions,
      );
      members.set(layer, {
        setCamera: (camera) => member.setSceneCamera(camera),
        publish: () => publish(member.drawSet()),
        registration,
      });
      addLayer(layer);
      scheduleRender();
      return {
        ...registration,
        setActive(active) {
          registration.setActive(active);
          scheduleRender();
        },
        release: () => removeLayer(layer),
      };
    },
    setCamera(next) {
      camera = next;
    },
    diagnostics: coordinator.stats,
    setQualityTargets(targets) {
      coordinator.setQualityTargets(targets);
      if (onFrameCadence) scheduleRender();
    },
    beginInteraction: coordinator.beginInteraction,
    endInteraction: coordinator.endInteraction,
    requestDeviceReset() {
      resetRequested = true;
      scheduleRender();
    },
    async renderFrame() {
      if (!camera) throw new Error("set a camera before rendering");
      if (resetRequested) {
        resetRequested = false;
        releaseLayers();
        detachView();
        configuration.finalize();
        attachView();
      }
      const epoch = visibilityEpoch;
      await initialize();
      const start = performance.now();
      resize();
      const current = device();
      if (current !== deviceSeen) {
        if (deviceSeen)
          for (const layer of layers) layer.releaseGraphicsResources();
        deviceSeen = current;
      }
      frame += 1;
      const context = { camera, frame };
      if (
        !document.hidden &&
        (options.maxUploadBytesPerInteractionFrame !== undefined ||
          (onFrameCadence && context.camera !== previousCadenceCamera))
      ) {
        previousCadenceCamera = context.camera;
        coordinator.noteRenderedCameras(
          new Map([[renderer, movementView(context.camera)]]),
        );
      }
      for (const member of members.values()) member.setCamera(context.camera);
      for (const member of actorMembers.keys())
        member.setSceneCamera(context.camera);
      coordinator.prepareFrame(frame, undefined, () => {
        for (const layer of layers) {
          members.get(layer)?.publish();
          layer.prepare(context);
        }
      });
      for (const layer of layers) layer.commit(context);
      applyCamera(context.camera);
      const ready = performance.now();
      renderWindow.render();
      const sent = performance.now();
      const managedUploadBytes = submissions.stats().lastFrameAdmittedBytes;
      await current?.queue.onSubmittedWorkDone();
      const complete = performance.now();
      reportCadence(start, complete - start, epoch);
      // Queue the next draw after the observation callback so its quality
      // decision applies to the next frame without a blank refresh tick.
      if (onFrameCadence && !document.hidden && coordinator.needsFrame())
        scheduleRender();
      return {
        frame: context.frame,
        managedUploadBytes,
        cpuPrepareMs: ready - start,
        cpuSubmitMs: sent - ready,
        queueWaitMs: complete - sent,
        uploadsPending: submissions.hasPending(),
        residentBytes: layers.reduce(
          (sum, layer) => sum + layer.residentBytes(),
          0,
        ),
      };
    },
    async readColorPixels() {
      if (!device() || !frame)
        throw new Error("Render a frame before reading color");
      const { colorValues, width, height } = await view.getPixelsAsync();
      return new ImageData(colorValues, width, height);
    },
    async adapterInfo() {
      const current = device();
      if (!current) return null;
      const info = (current as GPUDevice & { adapterInfo?: GPUAdapterInfo })
        .adapterInfo;
      return {
        vendor: info?.vendor,
        architecture: info?.architecture,
        device: info?.device,
        isFallbackAdapter: info?.isFallbackAdapter,
        description: info?.description,
        limits: {
          maxStorageBufferBindingSize:
            current.limits.maxStorageBufferBindingSize,
          maxBufferSize: current.limits.maxBufferSize,
        },
      };
    },
    dispose() {
      if (onFrameCadence) {
        cancelAnimationFrame(cadenceCallback);
        resetCadence();
        document.removeEventListener("visibilitychange", resetCadence);
      }
      detachView();
      for (const layer of layers) layer.dispose();
      layers.length = 0;
      members.clear();
      actorMembers.clear();
      coordinator.dispose();
      renderWindow.delete();
      configuration.finalize();
      configuration.delete();
    },
  };
};

const PASS_ORDER = ["ground", "opaque", "alphaMask", "translucent", "splat"];
const passOrder = (pass: string) => PASS_ORDER.indexOf(pass);

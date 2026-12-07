import "@kitware/vtk.js/Rendering/WebGPU/Profiles/Geometry";
// Registers the "WebGPU" view constructor; the profile only registers nodes.
import "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkWebGPUConfiguration from "@kitware/vtk.js/Rendering/WebGPU/Configuration";
import vtkWebGPUForwardPass from "@kitware/vtk.js/Rendering/WebGPU/ForwardPass";
import vtkWebGPUSourceOverTranslucentPass from "@kitware/vtk.js/Rendering/WebGPU/SourceOverTranslucentPass";
import type { WebGPUFrameTimes } from "@kitware/vtk.js/Rendering/WebGPU/FrameTimer";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";

import { deviceBudgets, type DeviceBudgets } from "../core/deviceBudgets";
import { createMemoryPool, type MemoryPool } from "../core/memoryPool";
import type { RenderLayer } from "../core/renderLayer";
import { projectionMatrix, type SceneCamera } from "../core/sceneCamera";
import type {
  SceneStreamedMember,
  SceneWorkMember,
  StreamedMemberContext,
} from "../core/streamedMember";
import {
  createStreamedSceneCoordinator,
  type StreamedMemberRegistrationOptions,
  type StreamedWorkRegistration,
} from "../core/streamedSceneCoordinator";
import {
  createResourcePipeline,
  type ResourcePipeline,
} from "../core/stream/resourcePipeline";
import type { SubmissionScheduler } from "../core/submissionScheduler";
import type { RenderTick } from "./frameLoop";

export type SceneHostOptions = {
  readonly container: HTMLElement;
  readonly canvas?: HTMLCanvasElement;
  readonly renderer?: ReturnType<typeof vtkRenderer.newInstance>;
  readonly renderWindow?: ReturnType<typeof vtkRenderWindow.newInstance>;
  readonly background?: readonly [number, number, number];
  /** Use traversal order across translucent actors and depth-test against opaque geometry. */
  readonly translucency?: "source-over";
  readonly maxUploadBytesPerFrame?: number;
  readonly memory?: MemoryPool;
  /** Supply a fixed profile for an explicitly configured view. */
  readonly deviceProfile?: DeviceBudgets;
  readonly scheduleRender?: () => void;
  /** Observe render ticks while this view is active. */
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
  readonly surfaceLayerMs: number;
  readonly uploadMs: number;
  /** Time from submit to the most recently observed GPU completion. */
  readonly queueWaitMs: number | null;
};

export type SceneHost = {
  readonly renderer: ReturnType<typeof vtkRenderer.newInstance>;
  readonly submissions: SubmissionScheduler;
  readonly memory: MemoryPool;
  readonly resources: ResourcePipeline;
  device(): GPUDevice | null;
  webGpuDevice(): vtkWebGPUDevice | null;
  memberContext(): StreamedMemberContext & {
    readonly resources: ResourcePipeline;
  };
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
  beginInteraction(): void;
  endInteraction(): void;
  /** Replace this view's device at the next frame without resetting its members. */
  requestDeviceReset(): void;
  /** Initialize the current device, recreating it if a reset was requested. */
  ready(): Promise<void>;
  /** Prepares and submits synchronously. Returns null while a device is needed. */
  render(tick: RenderTick): FrameReport | null;
  gpuTelemetry(): GpuTelemetry;
  onGpuFrameTimes(listener: (times: WebGPUFrameTimes) => void): () => void;
  budgets(): DeviceBudgets | undefined;
  setBudgets(budgets: DeviceBudgets): void;
  /** Read the resolved color attachment after rendering a frame. */
  readColorPixels(): Promise<ImageData>;
  adapterInfo(): Record<string, unknown> | null;
  dispose(): void;
};

type Api = Record<string, any>;

export type GpuTelemetry = {
  readonly framesInFlight: number;
  readonly submittedFrames: number;
  readonly completedFrames: number;
  readonly lastCompletionMs: number | null;
};

const emptyGpuTelemetry = () => ({
  framesInFlight: 0,
  submittedFrames: 0,
  completedFrames: 0,
  lastCompletionMs: null as number | null,
});

export const createSceneHost = (options: SceneHostOptions): SceneHost => {
  const renderWindow = options.renderWindow ?? vtkRenderWindow.newInstance();
  const renderer =
    options.renderer ??
    vtkRenderer.newInstance({
      background: [...(options.background ?? [0, 0, 0])],
    });
  const addedRenderer = !renderWindow.getRenderers().includes(renderer);
  if (addedRenderer) renderWindow.addRenderer(renderer);
  const canvasParent = options.canvas?.parentNode;
  const canvasNeighbor = options.canvas?.nextSibling;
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
  let surfaceLayerMs = 0;
  let resetRequested = false;

  const memory =
    options.memory ??
    createMemoryPool({ totalBytes: options.deviceProfile?.cacheBytes });
  const scheduleRender = options.scheduleRender ?? (() => {});
  const resources = createResourcePipeline(
    memory.stats().totalBytes,
    scheduleRender,
    navigator.hardwareConcurrency || 4,
  );
  const coordinator = createStreamedSceneCoordinator({
    memory,
    scheduleRender,
    maxUploadBytesPerFrame: options.maxUploadBytesPerFrame,
  });
  const { submissions } = coordinator;
  const onFrameCadence = options.onFrameCadence;
  let lastCamera: SceneCamera | undefined;
  let telemetry = emptyGpuTelemetry();
  let disposed = false;
  let initialization: Promise<void> | undefined;
  let profile = options.deviceProfile;
  let budgetStepApplied = false;
  const gpuTimingListeners = new Set<(times: WebGPUFrameTimes) => void>();
  let gpuTimingSubscription: { unsubscribe(): void } | undefined;
  const attachGpuTimer = () => {
    const timer = view.getFrameTimer();
    timer.setEnabled(gpuTimingListeners.size > 0);
    if (gpuTimingListeners.size && !gpuTimingSubscription)
      gpuTimingSubscription = timer.onFrameTimes((times: WebGPUFrameTimes) => {
        for (const listener of gpuTimingListeners) listener(times);
      });
  };
  let unbindDeviceError: (() => void) | undefined;

  const setBudgets = (next: DeviceBudgets) => {
    profile = next;
    memory.configure({ totalBytes: next.cacheBytes });
    resources.cache.setMaxBytes(next.cacheBytes);
    scheduleRender();
  };
  const reduceBudgets = () => {
    if (!profile || budgetStepApplied) return;
    budgetStepApplied = true;
    const halve = (value: number) => Math.max(1, Math.floor(value / 2));
    setBudgets({
      ...profile,
      cacheBytes: halve(memory.stats().totalBytes),
      budgets: {
        points: halve(profile.budgets.points),
        splats: halve(profile.budgets.splats),
        triangles: halve(profile.budgets.triangles),
      },
    });
  };

  const pixelRatio = () =>
    Math.min(
      camera?.devicePixelRatio ?? window.devicePixelRatio ?? 1,
      profile?.maxPixelRatio ?? Infinity,
    );

  const watchSubmission = (current: GPUDevice, submittedAt: number) => {
    const generation = telemetry;
    generation.framesInFlight += 1;
    generation.submittedFrames += 1;
    void current.queue.onSubmittedWorkDone().then(
      () => {
        generation.framesInFlight -= 1;
        generation.completedFrames += 1;
        generation.lastCompletionMs = performance.now() - submittedAt;
      },
      () => {
        generation.framesInFlight -= 1;
      },
    );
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

  let { width, height } = options.container.getBoundingClientRect();
  let appliedWidth = 0;
  let appliedHeight = 0;
  const resize = () => {
    const dpr = pixelRatio();
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (pixelWidth === appliedWidth && pixelHeight === appliedHeight) return;
    appliedWidth = pixelWidth;
    appliedHeight = pixelHeight;
    view.setSize(pixelWidth, pixelHeight);
  };
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    ({ width, height } = entry.contentRect);
    scheduleRender();
  });
  observer.observe(options.container);

  const webGpuDevice = (): vtkWebGPUDevice | null =>
    !disposed && view.getInitialized() ? (view.getDevice() ?? null) : null;
  const device = (): GPUDevice | null => webGpuDevice()?.getHandle() ?? null;

  const initialize = async () => {
    const initialized = await configuration.initialize();
    if (disposed) return;
    if (!initialized) {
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
    const current = device();
    if (!current || disposed) return;
    if (!profile) {
      const environment = navigator as Navigator & { deviceMemory?: number };
      const selected = deviceBudgets(
        {
          isFallbackAdapter: current.adapterInfo?.isFallbackAdapter,
          maxStorageBufferBindingSize:
            current.limits.maxStorageBufferBindingSize,
        },
        {
          logicalProcessors: environment.hardwareConcurrency,
          memoryGiB: environment.deviceMemory,
          canvasPixels: width * height,
        },
      );
      if (!options.memory) setBudgets(selected);
      else profile = selected;
    }
    const onDeviceError = (event: GPUUncapturedErrorEvent) => {
      if (event.error instanceof GPUOutOfMemoryError) reduceBudgets();
    };
    current.addEventListener("uncapturederror", onDeviceError);
    unbindDeviceError = () =>
      current.removeEventListener("uncapturederror", onDeviceError);
  };

  const releaseLayers = () => {
    for (const layer of layers) layer.releaseGraphicsResources();
    deviceSeen = null;
    telemetry = emptyGpuTelemetry();
  };
  const attachView = () => {
    appliedWidth = 0;
    appliedHeight = 0;
    view = renderWindow.newAPISpecificView(
      "WebGPU",
      options.canvas ? { canvas: options.canvas } : undefined,
    ) as unknown as Api;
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
    if (gpuTimingListeners.size) attachGpuTimer();
    deviceLoss = view.onDeviceLost(
      ({ recoverable }: { recoverable: boolean }) => {
        releaseLayers();
        if (recoverable) {
          reduceBudgets();
          resetRequested = true;
          scheduleRender();
        }
      },
    );
  };

  const detachView = () => {
    gpuTimingSubscription?.unsubscribe();
    gpuTimingSubscription = undefined;
    unbindDeviceError?.();
    unbindDeviceError = undefined;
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
    resources,
    device,
    webGpuDevice,
    memberContext: () => ({
      ...coordinator.workContext(),
      renderer,
      submissions,
      resources,
      devicePixelRatio: pixelRatio(),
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
    addMember<DrawSet>(
      member: SceneStreamedMember<DrawSet>,
      layer: RenderLayer,
      publish: (drawSet: DrawSet) => void,
      registrationOptions?: StreamedMemberRegistrationOptions,
    ) {
      if (members.has(layer))
        throw new Error("render layer already has a member");
      const work =
        layer.pass === "ground"
          ? {
              ...member,
              prepareFrame() {
                const start = performance.now();
                member.prepareFrame();
                surfaceLayerMs += performance.now() - start;
              },
            }
          : member;
      const registration = coordinator.registerWork(work, registrationOptions);
      let previous: DrawSet | undefined;
      let published = false;
      members.set(layer, {
        setCamera: (camera) => member.setSceneCamera(camera),
        publish() {
          const next = member.drawSet();
          if (!published || next !== previous) publish(next);
          previous = next;
          published = true;
        },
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
    beginInteraction: coordinator.beginInteraction,
    endInteraction: coordinator.endInteraction,
    requestDeviceReset() {
      resetRequested = true;
      scheduleRender();
    },
    async ready() {
      if (disposed) return;
      // Keep one initialization per view. A reset requested during this
      // initialization will be applied when the next tick calls ready.
      if (initialization) return initialization;
      if (resetRequested) {
        resetRequested = false;
        releaseLayers();
        detachView();
        configuration.finalize();
        attachView();
      }
      if (view.getInitialized()) return;
      initialization = initialize();
      try {
        await initialization;
      } finally {
        initialization = undefined;
      }
    },
    gpuTelemetry: () => ({ ...telemetry }),
    onGpuFrameTimes(listener) {
      gpuTimingListeners.add(listener);
      attachGpuTimer();
      return () => {
        gpuTimingListeners.delete(listener);
        if (gpuTimingListeners.size || disposed) return;
        gpuTimingSubscription?.unsubscribe();
        gpuTimingSubscription = undefined;
        attachGpuTimer();
      };
    },
    budgets: () => profile,
    setBudgets(next) {
      budgetStepApplied = false;
      setBudgets(next);
    },
    render({ timestamp, intervalMs }) {
      if (disposed || resetRequested || !view.getInitialized()) return null;
      if (!camera) throw new Error("set a camera before rendering");
      const current = device();
      if (!current) return null;
      const start = performance.now();
      resize();
      if (current !== deviceSeen) {
        if (deviceSeen)
          for (const layer of layers) layer.releaseGraphicsResources();
        deviceSeen = current;
      }
      frame += 1;
      resources.beginFrame(frame, timestamp);
      const dpr = pixelRatio();
      const context = {
        camera:
          dpr === camera.devicePixelRatio
            ? camera
            : { ...camera, devicePixelRatio: dpr },
        frame,
        timestamp,
      };
      if (lastCamera && lastCamera !== camera) coordinator.cameraChanged();
      lastCamera = camera;
      for (const member of members.values()) member.setCamera(context.camera);
      for (const member of actorMembers.keys())
        member.setSceneCamera(context.camera);
      surfaceLayerMs = 0;
      coordinator.prepareFrame(frame, undefined, () => {
        for (const layer of layers) {
          const start = performance.now();
          members.get(layer)?.publish();
          layer.prepare(context);
          if (layer.pass === "ground")
            surfaceLayerMs += performance.now() - start;
        }
      });
      const upload = resources.submit(coordinator.motion().moving);
      for (const layer of layers) {
        const start = performance.now();
        layer.commit(context);
        if (layer.pass === "ground")
          surfaceLayerMs += performance.now() - start;
      }
      resources.endFrame();
      applyCamera(context.camera);
      const ready = performance.now();
      renderWindow.render();
      const sent = performance.now();
      const managedUploadBytes = submissions.stats().lastFrameAdmittedBytes;
      watchSubmission(current, sent);
      if (!document.hidden) onFrameCadence?.(timestamp, intervalMs);
      if (coordinator.needsFrame()) scheduleRender();
      return {
        frame: context.frame,
        managedUploadBytes,
        cpuPrepareMs: ready - start,
        cpuSubmitMs: sent - ready,
        surfaceLayerMs,
        uploadMs: upload.elapsedMs,
        queueWaitMs: telemetry.lastCompletionMs,
        uploadsPending:
          submissions.hasPending() || resources.uploads.pending > 0,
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
    adapterInfo() {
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
      if (disposed) return;
      disposed = true;
      observer.disconnect();
      detachView();
      gpuTimingListeners.clear();
      for (const layer of layers) layer.dispose();
      layers.length = 0;
      members.clear();
      actorMembers.clear();
      coordinator.dispose();
      resources.dispose();
      if (addedRenderer) renderWindow.removeRenderer(renderer);
      if (!options.renderWindow) renderWindow.delete();
      if (!options.renderer) renderer.delete();
      if (options.canvas && canvasParent)
        canvasParent.insertBefore(
          options.canvas,
          canvasNeighbor?.parentNode === canvasParent ? canvasNeighbor : null,
        );
      configuration.finalize();
      configuration.delete();
    },
  };
};

const PASS_ORDER = ["ground", "opaque", "alphaMask", "translucent", "splat"];
const passOrder = (pass: string) => PASS_ORDER.indexOf(pass);

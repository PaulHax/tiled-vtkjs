import "@kitware/vtk.js/Rendering/WebGPU/Profiles/Geometry";
// Registers the "WebGPU" view constructor; the profile only registers nodes.
import "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkWebGPUConfiguration from "@kitware/vtk.js/Rendering/WebGPU/Configuration";
import vtkWebGPUOpaquePass from "@kitware/vtk.js/Rendering/WebGPU/OpaquePass";
import { createTerrainCoverage } from "./terrainCoverage";
import { SURFACE_TEXTURE_SLOTS } from "./surfaceTextureSlots";
import vtkWebGPUForwardPass from "@kitware/vtk.js/Rendering/WebGPU/ForwardPass";
import vtkWebGPUSourceOverTranslucentPass from "@kitware/vtk.js/Rendering/WebGPU/SourceOverTranslucentPass";
import type { WebGPUFrameTimes } from "@kitware/vtk.js/Rendering/WebGPU/FrameTimer";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";

import {
  deviceBudgets,
  framebufferPixelRatio,
  type DeviceBudgets,
} from "../core/deviceBudgets";
import type { RenderLayer } from "../core/renderLayer";
import { projectionMatrix, type SceneCamera } from "../core/sceneCamera";
import type {
  SceneStreamedMember,
  SceneWorkMember,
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
import type { RenderTick } from "./frameLoop";

export type SceneHostOptions = {
  readonly container: HTMLElement;
  readonly canvas?: HTMLCanvasElement;
  readonly renderer?: ReturnType<typeof vtkRenderer.newInstance>;
  readonly renderWindow?: ReturnType<typeof vtkRenderWindow.newInstance>;
  readonly background?: readonly [number, number, number];
  /** Use traversal order across translucent actors and depth-test against opaque geometry. */
  readonly translucency?: "source-over";
  readonly cacheBytes?: number;
  /** Supply a fixed profile for an explicitly configured view. */
  readonly deviceProfile?: DeviceBudgets;
  readonly scheduleRender?: () => void;
  readonly onError?: (error: unknown) => void;
  /** Observe render ticks while this view is active. */
  readonly onFrameCadence?: (
    timestamp: number,
    intervalMs: number | null,
  ) => void;
};

export type FrameReport = {
  readonly frame: number;
  readonly uploadsPending: boolean;
  readonly uploadJobs: number;
  readonly residentBytes: number;
  readonly cpuPrepareMs: number;
  readonly cpuSubmitMs: number;
  readonly surfaceLayerMs: number;
  readonly uploadMs: number;
  /** Time from submit to the most recently observed GPU completion. */
  readonly queueWaitMs: number | null;
};

export type SceneHost = {
  readonly terrainCoverage: ReturnType<typeof createTerrainCoverage>;
  readonly renderer: ReturnType<typeof vtkRenderer.newInstance>;
  readonly resources: ResourcePipeline;
  device(): GPUDevice | undefined;
  webGpuDevice(): vtkWebGPUDevice | undefined;
  memberContext(): {
    readonly resources: ResourcePipeline;
    readonly scheduleRender: () => void;
  };
  diagnostics(): ReturnType<
    ReturnType<typeof createStreamedSceneCoordinator>["stats"]
  >;
  addMember<DrawSet>(
    member: SceneStreamedMember<DrawSet>,
    layer: RenderLayer,
    publish: (drawSet: DrawSet) => void,
    options?: StreamedMemberRegistrationOptions,
  ): StreamedWorkRegistration;
  addWorkMember(
    member: SceneWorkMember,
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
  /** Backing bytes allocated by the streamed layers. */
  gpuBackingBytes(): number;
  onGpuFrameTimes(listener: (times: WebGPUFrameTimes) => void): () => void;
  budgets(): DeviceBudgets | undefined;
  setBudgets(budgets: DeviceBudgets): void;
  onBudgets(listener: (budgets: DeviceBudgets) => void): () => void;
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
  configuration.setOptionalFeatures([
    ...configuration.getOptionalFeatures(),
    "texture-compression-astc",
    "texture-compression-bc",
    "texture-compression-etc2",
  ]);
  let view: Api;
  let deviceLoss: { unsubscribe(): void };
  let deleteTranslucentPass: (() => void) | undefined;
  const layers: RenderLayer[] = [];
  const terrainCoverage = createTerrainCoverage();
  const gpuBackingBytes = () =>
    terrainCoverage.bytes() +
    layers.reduce((sum, layer) => sum + layer.residentBytes(), 0);
  const prepareFailures = new Set<RenderLayer>();
  const reportedFailures = new WeakMap<RenderLayer, "prepare" | "commit">();
  const frameErrors: Error[] = [];
  const recordFailure = (
    layer: RenderLayer,
    phase: "prepare" | "commit",
    cause: unknown,
  ) => {
    if (reportedFailures.get(layer) === phase) return;
    reportedFailures.set(layer, phase);
    const detail = cause instanceof Error ? cause.message : String(cause);
    frameErrors.push(
      new Error(layer.pass + " layer " + phase + " failed: " + detail, {
        cause,
      }),
    );
  };
  const members = new Map<
    RenderLayer,
    {
      readonly setCamera: (camera: SceneCamera) => void;
      readonly publish: () => void;
      readonly registration: StreamedWorkRegistration;
    }
  >();
  const workMembers = new Set<SceneWorkMember>();
  let camera: SceneCamera | undefined;
  let frame = 0;
  let deviceSeen: GPUDevice | undefined;
  let surfaceLayerMs = 0;
  let resetRequested: "loss" | "explicit" | undefined;

  const scheduleRender = options.scheduleRender ?? (() => {});
  const resources = createResourcePipeline(
    options.cacheBytes ?? options.deviceProfile?.cacheBytes ?? 512 * 1024 ** 2,
    scheduleRender,
    navigator.hardwareConcurrency || 4,
  );
  const coordinator = createStreamedSceneCoordinator(
    scheduleRender,
    () => resources.uploads.pending > 0,
  );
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

  const budgetListeners = new Set<(budgets: DeviceBudgets) => void>();
  const setBudgets = (next: DeviceBudgets) => {
    profile = next;
    resources.cache.setMaxBytes(next.cacheBytes);
    for (const listener of budgetListeners) listener(next);
    scheduleRender();
  };
  const reduceBudgets = () => {
    if (!profile || budgetStepApplied) return;
    budgetStepApplied = true;
    const halve = (value: number) => Math.max(1, Math.floor(value / 2));
    setBudgets({
      ...profile,
      cacheBytes: halve(resources.cache.maxBytes),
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
      framebufferPixelRatio(width * height),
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

  const webGpuDevice = (): vtkWebGPUDevice | undefined =>
    !disposed && view.getInitialized()
      ? (view.getDevice() ?? undefined)
      : undefined;
  const device = () => webGpuDevice()?.getHandle() ?? undefined;

  const initialize = async () => {
    const adapter = await navigator.gpu?.requestAdapter({
      powerPreference: configuration.getPowerPreference(),
    });
    if (disposed) return;
    if (adapter) {
      const {
        maxBufferSize,
        maxStorageBufferBindingSize,
        maxUniformBufferBindingSize,
        maxSampledTexturesPerShaderStage,
      } = adapter.limits;
      configuration.setRequiredLimits({
        maxBufferSize,
        maxStorageBufferBindingSize,
        maxUniformBufferBindingSize,
        maxSampledTexturesPerShaderStage: Math.min(
          SURFACE_TEXTURE_SLOTS,
          maxSampledTexturesPerShaderStage,
        ),
      } as GPUSupportedLimits);
    }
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
        },
      );
      setBudgets({
        ...selected,
        cacheBytes: options.cacheBytes ?? selected.cacheBytes,
      });
    }
    const onDeviceError = (event: GPUUncapturedErrorEvent) => {
      if (event.error instanceof GPUOutOfMemoryError) reduceBudgets();
    };
    current.addEventListener("uncapturederror", onDeviceError);
    unbindDeviceError = () =>
      current.removeEventListener("uncapturederror", onDeviceError);
  };

  const releaseLayers = () => {
    terrainCoverage.release();
    for (const layer of layers) layer.releaseGraphicsResources();
    deviceSeen = undefined;
    telemetry = emptyGpuTelemetry();
  };
  let clearPresentation = false;
  const attachView = () => {
    appliedWidth = 0;
    appliedHeight = 0;
    view = renderWindow.newAPISpecificView(
      "WebGPU",
      options.canvas ? { canvas: options.canvas } : undefined,
    ) as unknown as Api;
    view.setWebGPUConfiguration(configuration);
    const translucentPass =
      options.translucency === "source-over"
        ? vtkWebGPUSourceOverTranslucentPass.newInstance()
        : undefined;
    const forward = vtkWebGPUForwardPass.newInstance(
      translucentPass ? { translucentPass } : {},
    );
    const opaque = vtkWebGPUOpaquePass.newInstance();
    forward.setOpaquePass({
      ...opaque,
      traverse(node, renderView) {
        if (node.getRenderable() === renderer) {
          const handle = device();
          const encoder = renderView.getCommandEncoder();
          const canvas = renderView.getCanvas();
          if (handle && encoder && canvas) {
            if (clearPresentation) {
              const [r, g, b, a = 1] = renderer.getBackground();
              const target = renderView.getCurrentTexture();
              encoder
                .beginRenderPass({
                  colorAttachments: [
                    {
                      view: target.createView(),
                      loadOp: "clear",
                      storeOp: "store",
                      clearValue: [r, g, b, a],
                    },
                  ],
                })
                .end();
            }
            terrainCoverage.encode(handle, encoder, [
              canvas.width,
              canvas.height,
            ]);
          }
        }
        opaque.traverse(node, renderView);
      },
    });
    view.setRenderPasses([forward]);
    deleteTranslucentPass = () => {
      forward.delete();
      opaque.delete();
      translucentPass?.delete();
    };
    view.setContainer(options.container);
    renderWindow.addView(view as never);
    if (gpuTimingListeners.size) attachGpuTimer();
    deviceLoss = view.onDeviceLost(
      ({ recoverable }: { recoverable: boolean }) => {
        releaseLayers();
        if (recoverable) {
          reduceBudgets();
          resetRequested ??= "loss";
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
    // The final vtk.js blit touches only its viewport. Clear the surrounding
    // presentation pixels before a letterboxed scene and its overlays draw.
    clearPresentation =
      left > 0 ||
      top > 0 ||
      left + imageWidth < width ||
      top + imageHeight < height;

    renderer.setViewport(
      left / width,
      1 - (top + imageHeight) / height,
      (left + imageWidth) / width,
      1 - top / height,
    );

    // vtk.js accepts an explicit matrix in GL clip space and remaps its depth
    // to reversed Z. Convert the infinite projection's depth row back for it.
    const projection = projectionMatrix(c);
    vtkCamera.setParallelProjection(c.far !== undefined);
    for (let col = 0; col < projection.length; col += 4)
      projection[col + 2] = projection[col + 3]! - 2 * projection[col + 2]!;
    vtkCamera.setExplicitProjectionMatrix(projection);
    // WebGPU's perspective has no far plane, so far only feeds vtk.js's
    // stabilized center, placed halfway between near and far and moved once
    // it drifts 20 clipping ranges away. A far of twice the near plane keeps
    // that center within centimeters of the eye, which gives stock mappers
    // camera-relative precision too.
    vtkCamera.setClippingRange(c.near, c.far ?? 2 * c.near);
  };

  return {
    renderer,
    resources,
    device,
    webGpuDevice,
    memberContext: () => ({ resources, scheduleRender }),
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
    addWorkMember(member, options) {
      if (workMembers.has(member))
        throw new Error("scene work member already registered");
      const registration = coordinator.registerWork(member, options);
      workMembers.add(member);
      scheduleRender();
      return {
        ...registration,
        release() {
          workMembers.delete(member);
          registration.release();
        },
      };
    },
    setCamera(next) {
      camera = next;
    },
    diagnostics: coordinator.stats,
    beginInteraction: coordinator.beginInteraction,
    endInteraction: coordinator.endInteraction,
    requestDeviceReset() {
      resetRequested = "explicit";
      scheduleRender();
    },
    async ready() {
      if (disposed) return;
      // Keep one initialization per view. A reset requested during this
      // initialization will be applied when the next tick calls ready.
      if (initialization) return initialization;
      const reset = resetRequested;
      if (reset) {
        resetRequested = undefined;
        releaseLayers();
        detachView();
        // The previous view and its replacement share native recovery's
        // configuration initialization. An explicit reset needs a new device.
        if (reset === "explicit") configuration.finalize();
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
    gpuBackingBytes,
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
    onBudgets(listener) {
      budgetListeners.add(listener);
      return () => {
        budgetListeners.delete(listener);
      };
    },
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
      for (const member of workMembers) member.setSceneCamera(context.camera);
      surfaceLayerMs = 0;
      coordinator.prepareFrame();
      prepareFailures.clear();
      frameErrors.length = 0;
      for (const layer of layers) {
        const start = performance.now();
        try {
          members.get(layer)?.publish();
          layer.prepare(context);
        } catch (error) {
          prepareFailures.add(layer);
          recordFailure(layer, "prepare", error);
        }
        if (layer.pass === "ground")
          surfaceLayerMs += performance.now() - start;
      }
      const upload = resources.submit(coordinator.motion().moving);
      for (const layer of layers) {
        if (prepareFailures.has(layer)) continue;
        const start = performance.now();
        try {
          layer.commit(context);
          reportedFailures.delete(layer);
        } catch (error) {
          recordFailure(layer, "commit", error);
        }
        if (layer.pass === "ground")
          surfaceLayerMs += performance.now() - start;
      }
      resources.endFrame();
      applyCamera(context.camera);
      const ready = performance.now();
      renderWindow.render();
      const sent = performance.now();
      watchSubmission(current, sent);
      if (!document.hidden) onFrameCadence?.(timestamp, intervalMs);
      for (const error of frameErrors) options.onError?.(error);
      return {
        frame: context.frame,
        cpuPrepareMs: ready - start,
        cpuSubmitMs: sent - ready,
        surfaceLayerMs,
        uploadMs: upload.elapsedMs,
        queueWaitMs: telemetry.lastCompletionMs,
        uploadsPending: resources.uploads.pending > 0,
        uploadJobs: upload.jobs,
        residentBytes: gpuBackingBytes(),
      };
    },
    terrainCoverage,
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
      workMembers.clear();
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

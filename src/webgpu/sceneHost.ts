import "@kitware/vtk.js/Rendering/WebGPU/Profiles/Geometry";
// Register the WebGPU view separately from the profile nodes.
import "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkWebGPUConfiguration from "@kitware/vtk.js/Rendering/WebGPU/Configuration";
import { createTerrainCoverage } from "./terrainCoverage";
import vtkWebGPUForwardPass from "@kitware/vtk.js/Rendering/WebGPU/ForwardPass";
import vtkWebGPUSourceOverTranslucentPass from "@kitware/vtk.js/Rendering/WebGPU/SourceOverTranslucentPass";
import vtkWebGPUEDLPass from "@kitware/vtk.js/Rendering/WebGPU/EDLPass";
import type { WebGPUFrameTimes } from "@kitware/vtk.js/Rendering/WebGPU/FrameTimer";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";

import {
  deviceBudgets,
  fallbackBudgets,
  framebufferPixelRatio,
  type DeviceBudgets,
} from "../core/deviceBudgets";
import type { OverlayContext, RenderLayer } from "../core/renderLayer";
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
import { createGroundBlend } from "./groundBlend";
import { warmRasterMipmaps } from "./rasterMipmaps";
import {
  onRenderPipelinesReady,
  pendingRenderPipelines,
  renderPipelinesSettled,
  setRenderPipelineCompileMode,
  type PipelineCompileMode,
} from "./renderPipelines";

/** Accentuate depth edges by shading pixels behind closer neighbors. Requires single sampling. */
export type EyeDomeLighting = Readonly<{
  /** Shading intensity. Use 0 to disable or 1 for the default. */
  strength?: number;
  /** Distance to neighboring samples, in canvas pixels. Default 1. */
  radius?: number;
  /** Include diagonals by default. Use 4 for axial neighbors only. */
  neighbourCount?: 4 | 8;
}>;

export type SceneHostOptions = {
  readonly container: HTMLElement;
  readonly canvas?: HTMLCanvasElement;
  readonly renderer?: ReturnType<typeof vtkRenderer.newInstance>;
  readonly renderWindow?: ReturnType<typeof vtkRenderWindow.newInstance>;
  readonly background?: readonly [number, number, number];
  /** Draw translucent actors in traversal order with opaque depth testing. */
  readonly translucency?: "source-over";
  readonly cacheBytes?: number;
  /** Use these limits from the first selection, even during device setup. */
  readonly budgets?: Partial<DeviceBudgets["budgets"]>;
  /**
   * The default sync mode compiles on demand. Async startup defers draws
   * until compilation finishes and requests a new frame for each completion.
   */
  readonly pipelineCompileMode?: PipelineCompileMode;
  /** Opt into depth shading for opaque geometry. */
  readonly eyeDomeLighting?: EyeDomeLighting;
  /** Use a fixed budget profile for this view. */
  readonly deviceProfile?: DeviceBudgets;
  readonly scheduleRender?: () => void;
  readonly onError?: (error: unknown) => void;
  /** Report frame cadence while the document is visible. */
  readonly onFrameCadence?: (
    timestamp: number,
    intervalMs: number | null,
  ) => void;
};

export type FrameReport = {
  readonly frame: number;
  readonly uploadsPending: boolean;
  /** The device still has pipelines compiling. */
  readonly pipelinesPending: boolean;
  readonly uploadJobs: number;
  readonly residentBytes: number;
  readonly cpuPrepareMs: number;
  readonly cpuSubmitMs: number;
  readonly surfaceLayerMs: number;
  readonly uploadMs: number;
  /** Elapsed time from submission to the last reported GPU completion. */
  readonly queueWaitMs: number | null;
};

export type InteractionLimits = {
  readonly maxSplats: number;
  readonly maxPatches: number;
  readonly alphaCutoff: number;
};

export type SceneHost = {
  /** Limit detail during interaction without resizing buffers or the canvas. */
  interactionLimits(): InteractionLimits | undefined;
  setInteractionLimits(limits?: InteractionLimits): void;
  readonly terrainCoverage: ReturnType<typeof createTerrainCoverage>;
  readonly renderer: ReturnType<typeof vtkRenderer.newInstance>;
  readonly resources: ResourcePipeline;
  device(): GPUDevice | undefined;
  webGpuDevice(): vtkWebGPUDevice | undefined;
  memberContext(): {
    readonly patchLimit: () => number | undefined;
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
  /** Pass undefined to remove the lighting pass. */
  setEyeDomeLighting(settings: EyeDomeLighting | undefined): void;
  beginInteraction(): void;
  endInteraction(): void;
  /** Keep members registered while replacing the device on the next frame. */
  requestDeviceReset(): void;
  /**
   * Concurrent callers share device setup. A reset triggers a fresh setup.
   * Disposal rejects calls with AbortError.
   */
  ready(): Promise<void>;
  /** Submit a frame, or start selection and return null during device setup. */
  render(tick: RenderTick): FrameReport | null;
  gpuTelemetry(): GpuTelemetry;
  /** Storage held by all streamed layers, in bytes. */
  gpuBackingBytes(): number;
  onGpuFrameTimes(listener: (times: WebGPUFrameTimes) => void): () => void;
  /** During setup, return overrides with fallback values or undefined without overrides. */
  budgets(): DeviceBudgets | undefined;
  setBudgets(budgets: DeviceBudgets): void;
  onBudgets(listener: (budgets: DeviceBudgets) => void): () => void;
  /** Scale the forward pass by 1/factor (1 to 4). Overlays keep canvas resolution. */
  setImageReductionFactor(factor: number): void;
  /** Finish deferred draws before copying color pixels. */
  readColorPixels(): Promise<ImageData>;
  adapterInfo(): Record<string, unknown> | null;
  dispose(): void;
};

type Api = Record<string, any>;
type ForwardPass = ReturnType<typeof vtkWebGPUForwardPass.newInstance>;
type FailureStage = "prepare" | "commit" | "overlay";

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

const disposedError = () => new DOMException("Scene host closed", "AbortError");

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
  let viewPipelinesReady: { unsubscribe(): void };
  let disposePasses: (() => void) | undefined;
  let edl = options.eyeDomeLighting;
  let updateLightingPass = () => {};
  const layers: RenderLayer[] = [];
  const terrainCoverage = createTerrainCoverage();
  const gpuBackingBytes = () =>
    terrainCoverage.bytes() +
    layers.reduce((sum, layer) => sum + layer.residentBytes(), 0);
  const prepareFailures = new Set<RenderLayer>();
  const reportedFailures = new WeakMap<RenderLayer, FailureStage>();
  const frameErrors: Error[] = [];
  const recordFailure = (
    layer: RenderLayer,
    stage: FailureStage,
    cause: unknown,
  ) => {
    if (reportedFailures.get(layer) === stage) return;
    reportedFailures.set(layer, stage);
    const detail = cause instanceof Error ? cause.message : String(cause);
    frameErrors.push(
      new Error(layer.pass + " layer " + stage + " failed: " + detail, {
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
  let interactionLimits: InteractionLimits | undefined;
  let reductionFactor = 1;
  let previousSkip = -Infinity;
  let overloaded = false;
  let lastPaint = 0;
  let lastOverload = -Infinity;
  let resumeUntil = 0;
  let forwardPass: ForwardPass | undefined;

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
  let unsubscribePipelines: (() => void) | undefined;
  const startupCompileMode = options.pipelineCompileMode ?? "sync";
  let compileMode = startupCompileMode;
  let deferredDraws = false;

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

  const compiling = (current: GPUDevice) =>
    !!webGpuDevice()?.hasPendingPipelines() ||
    pendingRenderPipelines(current) > 0;
  // Compile later variants synchronously to avoid gaps after startup.
  const finishStartup = (current: GPUDevice) => {
    if (compileMode !== "async") return;
    const pending = webGpuDevice()?.hasPendingPipelines();
    if (pending) deferredDraws = true;
    if (!deferredDraws || pending || pendingRenderPipelines(current)) return;
    compileMode = "sync";
    view.setPipelineCompileMode(compileMode);
    setRenderPipelineCompileMode(current, compileMode);
  };
  const webGpuDevice = (): vtkWebGPUDevice | undefined =>
    !disposed && view.getInitialized()
      ? (view.getDevice() ?? undefined)
      : undefined;
  const device = () => webGpuDevice()?.getHandle() ?? undefined;

  const initialize = async () => {
    const initialized = await configuration.initialize();
    if (disposed) throw disposedError();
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
    if (disposed) throw disposedError();
    const current = device();
    if (!current) return;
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
        budgets: { ...selected.budgets, ...options.budgets },
      });
    }
    const onDeviceError = (event: GPUUncapturedErrorEvent) => {
      if (event.error instanceof GPUOutOfMemoryError) reduceBudgets();
    };
    current.addEventListener("uncapturederror", onDeviceError);
    setRenderPipelineCompileMode(current, compileMode);
    unsubscribePipelines?.();
    unsubscribePipelines = onRenderPipelinesReady(current, scheduleRender);
    if (compileMode === "async") warmRasterMipmaps(current);
    unbindDeviceError = () =>
      current.removeEventListener("uncapturederror", onDeviceError);
  };

  const releaseLayers = () => {
    terrainCoverage.release();
    for (const layer of layers) layer.releaseGraphicsResources();
    deviceSeen = undefined;
    telemetry = emptyGpuTelemetry();
  };
  const encodeOverlays = (renderView: Api, forward: ForwardPass) => {
    const overlays = layers.filter(
      (mapLayer) => mapLayer.encodeOverlay && !prepareFailures.has(mapLayer),
    );
    if (!overlays.length) return;
    const resource = device();
    const commandEncoder: GPUCommandEncoder | undefined =
      renderView.getCommandEncoder();
    const depth = forward.getOpaquePass()?.getDepthTextureView()?.getHandle();
    if (!resource || !commandEncoder || !depth) return;
    const imageTexture: GPUTexture = renderView.getCurrentTexture();
    const pass = commandEncoder.beginRenderPass({
      label: "scene overlays",
      colorAttachments: [
        {
          view: imageTexture.createView(),
          loadOp: renderView.beginPresentationWrite(),
          storeOp: "store",
          clearValue: [0, 0, 0, 0],
        },
      ],
    });
    const [fullWidth, fullHeight] = forward.getFullImageSize();
    const [reducedWidth, reducedHeight] = forward.getReducedImageSize();
    const ctx: OverlayContext = {
      device: resource,
      pass,
      format: renderView.getPresentationFormat(),
      canvasSize: [imageTexture.width, imageTexture.height],
      depth,
      depthScale: [
        fullWidth > 0 ? reducedWidth / fullWidth : 1,
        fullHeight > 0 ? reducedHeight / fullHeight : 1,
      ],
    };
    for (const layer of overlays) {
      try {
        layer.encodeOverlay!(ctx);
      } catch (failure) {
        recordFailure(layer, "overlay", failure);
      }
    }
    pass.end();
  };
  const attachView = () => {
    appliedWidth = 0;
    appliedHeight = 0;
    view = renderWindow.newAPISpecificView(
      "WebGPU",
      options.canvas ? { canvas: options.canvas } : undefined,
    ) as unknown as Api;
    view.setWebGPUConfiguration(configuration);
    compileMode = startupCompileMode;
    deferredDraws = false;
    view.setPipelineCompileMode(compileMode);
    viewPipelinesReady = view.onPipelinesReady(scheduleRender);
    const translucentPass =
      options.translucency === "source-over"
        ? vtkWebGPUSourceOverTranslucentPass.newInstance()
        : undefined;
    const forward = vtkWebGPUForwardPass.newInstance(
      translucentPass ? { translucentPass } : {},
    );
    forward.setPreOpaquePasses(renderer, [
      {
        traverse(_rendererNode, renderView) {
          const handle = device();
          const canvas = renderView.getCanvas();
          const encoder = renderView.getCommandEncoder();
          if (handle && canvas && encoder) {
            terrainCoverage.encode(handle, encoder, [
              canvas.width,
              canvas.height,
            ]);
          }
        },
      },
    ]);
    forward.setImageReductionFactor(reductionFactor);
    forwardPass = forward;
    const blend = createGroundBlend(forward, layers);
    view.setRenderPasses([
      blend,
      {
        traverse: (renderView: Api) => encodeOverlays(renderView, forward),
      },
    ]);
    let lightingPass:
      | ReturnType<typeof vtkWebGPUEDLPass.newInstance>
      | undefined;
    updateLightingPass = () => {
      if (!edl) {
        if (!lightingPass) return;
        forward.setPostOpaquePasses(renderer, []);
        lightingPass.releaseGraphicsResources();
        lightingPass.delete();
        lightingPass = undefined;
        return;
      }
      const { strength = 1, radius = 1, neighbourCount = 8 } = edl;
      lightingPass ??= vtkWebGPUEDLPass.newInstance();
      lightingPass.setStrength(strength);
      lightingPass.setRadius(radius);
      lightingPass.setNeighbourCount(neighbourCount);
      forward.setPostOpaquePasses(renderer, [lightingPass]);
    };
    updateLightingPass();
    disposePasses = () => {
      forwardPass = undefined;
      forward.delete();
      translucentPass?.delete();
      lightingPass?.delete();
      lightingPass = undefined;
      updateLightingPass = () => {};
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
    unsubscribePipelines?.();
    unsubscribePipelines = undefined;
    viewPipelinesReady.unsubscribe();
    deviceLoss.unsubscribe();
    renderWindow.removeView(view as never);
    view.releaseGraphicsResources();
    view.setContainer(null);
    view.delete();
    disposePasses?.();
    disposePasses = undefined;
  };
  attachView();

  const applyCamera = (c: SceneCamera) => {
    const vtkCamera = renderer.getActiveCamera();
    const [x, y, z] = c.eye;
    vtkCamera.setPositionAndFocalPoint(
      [x, y, z],
      [x + c.forward[0], y + c.forward[1], z + c.forward[2]],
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

    // Undo reversed Z before vtk.js converts the GL projection to WebGPU.
    const projection = projectionMatrix(c);
    vtkCamera.setParallelProjection(c.far !== undefined);
    for (let col = 0; col < projection.length; col += 4)
      projection[col + 2] = projection[col + 3]! - 2 * projection[col + 2]!;
    // vtk.js compares matrix references. Keep a stationary camera unchanged
    // while new pages stream in, including frames with a projection warp.
    const previous = vtkCamera.getExplicitProjectionMatrix();
    if (!previous || projection.some((value, i) => value !== previous[i]))
      vtkCamera.setExplicitProjectionMatrix(projection);
    // Infinite perspective uses far only to stabilize the origin. Keep it
    // close to the eye for camera-relative precision in standard mappers.
    vtkCamera.setClippingRange(c.near, c.far ?? 2 * c.near);
  };

  const setupView = async () => {
    const reset = resetRequested;
    if (reset) {
      resetRequested = undefined;
      releaseLayers();
      detachView();
      // Only an explicit reset gives up the shared device.
      if (reset === "explicit") configuration.finalize();
      attachView();
    }
    if (!view.getInitialized()) await initialize();
  };

  const beginSelection = (timestamp: number, current: SceneCamera) => {
    frame += 1;
    resources.beginFrame(frame, timestamp);
    const dpr = pixelRatio();
    const camera =
      dpr === current.devicePixelRatio
        ? current
        : { ...current, devicePixelRatio: dpr };
    for (const member of members.values()) member.setCamera(camera);
    for (const member of workMembers) member.setSceneCamera(camera);
    return { camera, frame, timestamp };
  };

  return {
    renderer,
    resources,
    device,
    webGpuDevice,
    interactionLimits: () => interactionLimits,
    setInteractionLimits(limits) {
      if (limits) {
        const { maxPatches, maxSplats, alphaCutoff } = limits;
        const validCount = (count: number) =>
          Number.isSafeInteger(count) && count > 0;
        if (
          !validCount(maxPatches) ||
          !validCount(maxSplats) ||
          !(alphaCutoff >= 0 && alphaCutoff <= 1)
        )
          throw new RangeError(
            "Use positive integer counts for patches and splats and an alpha cutoff from 0 to 1",
          );
      }
      interactionLimits = limits;
      if (profile) for (const listener of budgetListeners) listener(profile);
      scheduleRender();
    },
    memberContext: () => ({
      resources,
      scheduleRender,
      patchLimit: () => interactionLimits?.maxPatches,
    }),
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
    setEyeDomeLighting(settings) {
      edl = settings;
      updateLightingPass();
      scheduleRender();
    },
    diagnostics: coordinator.stats,
    beginInteraction: coordinator.beginInteraction,
    endInteraction: coordinator.endInteraction,
    requestDeviceReset() {
      resetRequested = "explicit";
      scheduleRender();
    },
    ready() {
      if (disposed) return Promise.reject(disposedError());
      // Defer resets requested during setup until the next call.
      return (initialization ??= setupView().finally(() => {
        initialization = undefined;
      }));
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
    budgets: () =>
      profile ??
      (options.budgets && {
        cacheBytes: resources.cache.maxBytes,
        budgets: { ...fallbackBudgets, ...options.budgets },
        maxPixelRatio: Infinity,
      }),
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
    render({ timestamp, intervalMs, gpuBackpressure }) {
      if (disposed) return null;
      const current = resetRequested ? undefined : device();
      if (!current) {
        // Fetch and decode while the device starts.
        if (!camera) return null;
        beginSelection(timestamp, camera);
        coordinator.prepareFrame();
        resources.endSelection();
        return null;
      }
      if (!camera) throw new Error("set a camera before rendering");
      const start = performance.now();
      resize();
      if (current !== deviceSeen) {
        if (deviceSeen)
          for (const layer of layers) layer.releaseGraphicsResources();
        deviceSeen = current;
      }
      // Selection-only ticks do not advance the camera baseline.
      const cameraChanged = !!lastCamera && lastCamera !== camera;
      if (cameraChanged) coordinator.cameraChanged();
      lastCamera = camera;
      const ctx = {
        ...beginSelection(timestamp, camera),
        moving: coordinator.motion().moving,
      };
      surfaceLayerMs = 0;
      prepareFailures.clear();
      frameErrors.length = 0;
      const runLayers = (phase: "prepare" | "commit") => {
        if (phase === "prepare") coordinator.prepareFrame();
        for (const mapLayer of layers) {
          if (prepareFailures.has(mapLayer)) continue;
          const ground = mapLayer.pass === "ground";
          const startedAt = ground ? performance.now() : 0;
          try {
            if (phase === "prepare") members.get(mapLayer)?.publish();
            mapLayer[phase](ctx);
            if (phase === "commit") reportedFailures.delete(mapLayer);
          } catch (failure) {
            if (phase === "prepare") prepareFailures.add(mapLayer);
            recordFailure(mapLayer, phase, failure);
          }
          if (ground) surfaceLayerMs += performance.now() - startedAt;
        }
      };
      runLayers("prepare");
      const upload = resources.submit(coordinator.motion().moving);
      // Include uploads that finished in this frame.
      if (upload.readyTiles) runLayers("prepare");
      runLayers("commit");
      resources.endFrame();
      applyCamera(ctx.camera);

      // Require separate missed frames. A single queue stall after idle or
      // a slow browser callback alone should not change the image.
      if (!cameraChanged || intervalMs === null) {
        previousSkip = -Infinity;
        overloaded = false;
      } else if (gpuBackpressure) {
        overloaded ||= timestamp - previousSkip < 200;
        previousSkip = timestamp;
      }
      // After a long idle the first submissions may queue at low GPU clocks.
      // Only anticipate this cost for a recently GPU-limited view.
      if (timestamp - lastPaint > 3000 && timestamp - lastOverload < 60000)
        resumeUntil = timestamp + 250;
      lastPaint = timestamp;
      const resuming = cameraChanged && timestamp < resumeUntil;
      let scale = 1;
      if ((overloaded || resuming) && reductionFactor === 1) {
        const pixels = appliedWidth * appliedHeight;
        for (const layer of layers) {
          const target = layer.motionPixelBudget;
          if (!target || pixels <= target) continue;
          if (overloaded) lastOverload = timestamp;
          const limit = resuming ? 2 : 1.25;
          const ratio = Math.sqrt(pixels / target);
          scale = Math.max(
            scale,
            Math.min(limit, resuming ? (ratio * 4) / 3 : ratio),
          );
        }
      }
      forwardPass?.setImageReductionFactor(scale > 1 ? scale : reductionFactor);
      // Guarantee one native-resolution paint when the camera stops.
      if (scale > 1) scheduleRender();
      const ready = performance.now();
      renderWindow.render();
      const sent = performance.now();
      watchSubmission(current, sent);
      finishStartup(current);
      if (!document.hidden) onFrameCadence?.(timestamp, intervalMs);
      for (const error of frameErrors) options.onError?.(error);
      return {
        frame: ctx.frame,
        cpuPrepareMs: ready - start,
        cpuSubmitMs: sent - ready,
        surfaceLayerMs,
        uploadMs: upload.elapsedMs,
        queueWaitMs: telemetry.lastCompletionMs,
        uploadsPending: resources.uploads.pending > 0,
        pipelinesPending: compiling(current),
        uploadJobs: upload.jobs,
        residentBytes: gpuBackingBytes(),
      };
    },
    terrainCoverage,
    setImageReductionFactor(factor) {
      reductionFactor = factor;
      if (forwardPass?.setImageReductionFactor(factor)) scheduleRender();
    },
    async readColorPixels() {
      const current = device();
      if (!current || current !== deviceSeen || !frame)
        throw new Error("Render a frame before reading color");
      finishStartup(current);
      while (compiling(current)) {
        await Promise.all([
          webGpuDevice()?.waitForPendingPipelines(),
          renderPipelinesSettled(current),
        ]);
        if (device() !== current)
          throw new Error("GPU device changed while reading pixels");
        renderWindow.render();
        watchSubmission(current, performance.now());
      }
      finishStartup(current);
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

const RENDER_ORDER = [
  "ground",
  "opaque",
  "alphaMask",
  "translucent",
  "splat",
  "overlay",
];
const passOrder = (pass: string) => RENDER_ORDER.indexOf(pass);

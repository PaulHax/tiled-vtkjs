import type { SplatQuality } from "../tiles3d/webgpu/splatPageLayer";
import { decodeAssets, type DecodeAssets } from "../assets/index";
import type { Attribution } from "../core/attribution";
import type { DeviceBudgets } from "../core/deviceBudgets";
import { geodeticFromDegrees } from "../core/ellipsoid";
import { createProjectedImages } from "../webgpu/projectedImages";
import { lookAt, type SceneCamera } from "../core/sceneCamera";
import {
  createSceneFrame,
  geodeticToScene,
  type SceneFrame,
} from "../core/sceneFrame";
import type { SceneExtent } from "../core/sceneNavigation";
import { DecodeWorkerPool } from "../tiles3d/decode";
import { createFrameLoop, type FrameLoop } from "../webgpu/frameLoop";
import {
  createSceneHost,
  type FrameReport,
  type SceneHostOptions,
} from "../webgpu/sceneHost";
import type { MountedContent, SceneContent } from "./content";
import { installGlobeNavigation } from "./navigation";
import { createGoogleMapsAttributionPresenter } from "./googleMapsAttributionPresenter";

export type GeographicPosition = {
  readonly lon: number;
  readonly lat: number;
  readonly height: number;
};

export const sceneFrameAt = ({
  lon,
  lat,
  height,
}: GeographicPosition): SceneFrame =>
  createSceneFrame(geodeticFromDegrees(lon, lat, height));

export type StreamingSceneOptions = Pick<
  SceneHostOptions,
  | "background"
  | "renderer"
  | "renderWindow"
  | "translucency"
  | "pipelineCompileMode"
  | "eyeDomeLighting"
> & {
  readonly canvas?: HTMLCanvasElement;
  readonly container?: HTMLElement;
  readonly frame: SceneFrame;
  readonly initialCamera?: SceneCamera;
  readonly memory?: { readonly cacheBytes: number };
  readonly budgets?: Partial<DeviceBudgets["budgets"]>;
  readonly assets?: DecodeAssets;
  readonly splatQuality?: SplatQuality;
  /** Reports content and render errors. Catch setup failures via `ready()`. */
  readonly onError?: (error: unknown) => void;
};

export type StreamingSceneMember<Value> = {
  readonly ready: Promise<Value>;
  setVisible(visible: boolean): void;
  release(): void;
};

/**
 * Tiles can load and decode while WebGPU starts. Drawing waits for the device.
 */
export const createStreamingScene = (config: StreamingSceneOptions) => {
  const container = config.container ?? config.canvas?.parentElement;
  if (!container)
    throw new Error(
      "A streaming scene requires a container or an attached canvas",
    );
  const assets = config.assets ?? decodeAssets();
  const members = new Set<{
    readonly close: () => void;
    readonly abort: AbortController;
    visible: boolean;
    mounted?: MountedContent<unknown>;
  }>();
  const visibleWarnings = (
    field: "ignoredExtensions" | "unsupportedStyleFeatures",
  ) => {
    const warnings = new Set<string>();
    for (const { visible, mounted } of members) {
      if (visible)
        for (const warning of mounted?.[field]?.() ?? []) warnings.add(warning);
    }
    return [...warnings].sort();
  };
  const frameListeners = new Set<
    (camera: SceneCamera, report: FrameReport) => void
  >();
  const presentationListeners = new Set<
    (timestamp: number, interval: number | null) => void
  >();
  const attributionListeners = new Set<
    (credits: readonly Attribution[]) => void
  >();
  let attributions: readonly Attribution[] = [];
  let attributionSignature = "";
  let googleAttribution:
    | ReturnType<typeof createGoogleMapsAttributionPresenter>
    | undefined;
  let workers: DecodeWorkerPool | undefined;
  let loop: FrameLoop | undefined;
  let interaction = false;
  let nextId = 0;
  let disposed = false;
  const invalidate = () => loop?.invalidate();
  const host = createSceneHost({
    container,
    canvas: config.canvas,
    renderer: config.renderer,
    renderWindow: config.renderWindow,
    background: config.background,
    translucency: config.translucency ?? "source-over",
    pipelineCompileMode: config.pipelineCompileMode,
    eyeDomeLighting: config.eyeDomeLighting,
    cacheBytes: config.memory?.cacheBytes,
    budgets: config.budgets,
    scheduleRender: invalidate,
    onError: config.onError,
    onFrameCadence(timestamp, interval) {
      for (const listener of presentationListeners)
        listener(timestamp, interval);
    },
  });
  const projectors = createProjectedImages(
    host.device,
    invalidate,
    config.onError,
  );
  host.addLayer(projectors.layer);
  const viewport = () =>
    [
      Math.max(1, (config.canvas ?? container).clientWidth),
      Math.max(1, (config.canvas ?? container).clientHeight),
    ] as const;
  const camera = installGlobeNavigation({
    container: config.canvas ?? container,
    frame: config.frame,
    surface: () => {
      for (const state of members)
        if (state.visible && state.mounted?.surface)
          return state.mounted.surface;
    },
    replacementHeight: (point) =>
      host.terrainCoverage.heightAt(config.frame, point),
    *replacements() {
      for (const { visible, mounted } of members) {
        if (visible && mounted?.replacementPick) yield mounted.replacementPick;
      }
    },
    camera:
      config.initialCamera ??
      lookAt([0, 0, 800], [0, 0, 0], [0, 1, 0], {
        viewportCssPx: viewport(),
        devicePixelRatio: window.devicePixelRatio,
      }),
    terrainClearance: true,
    schedulePaint: invalidate,
    beginInteraction() {
      interaction = true;
      host.beginInteraction();
      invalidate();
    },
    endInteraction() {
      interaction = false;
      host.endInteraction();
      invalidate();
    },
  });
  const resize = new ResizeObserver(() => {
    camera.resizePerspective(viewport(), window.devicePixelRatio);
    invalidate();
  });
  resize.observe(config.canvas ?? container);

  const updateAttributions = () => {
    const seen = new Map<string, Attribution>();
    let googleSources: Map<string, number> | undefined;
    for (const state of members) {
      if (!state.visible) continue;
      for (const credit of state.mounted?.attributions?.() ?? [])
        seen.set(JSON.stringify([credit.text, credit.url]), credit);
      const drawn = state.mounted?.googleCredits?.();
      if (!drawn) continue;
      googleSources ??= new Map();
      for (const tile of drawn)
        for (const credit of tile)
          googleSources.set(credit, (googleSources.get(credit) ?? 0) + 1);
    }
    const googleLabels =
      googleSources &&
      [...googleSources]
        .sort(([a, aCount], [b, bCount]) => bCount - aCount || (a < b ? -1 : 1))
        .map(([name]) => name);
    if (googleLabels) {
      googleAttribution ??= createGoogleMapsAttributionPresenter(container);
      seen.set(JSON.stringify(["Google Maps", googleLabels]), {
        text: "Google Maps",
        provider: "google-maps",
        sources: googleLabels,
      });
    }
    googleAttribution?.update(googleLabels);
    const signature = JSON.stringify([...seen.keys()]);
    if (signature === attributionSignature) return;
    attributionSignature = signature;
    attributions = [...seen.values()];
    for (const listener of attributionListeners) listener(attributions);
  };

  loop = createFrameLoop({
    host,
    keepAlive: () => interaction || camera.animating(),
    beforeRender(timestamp) {
      camera.advance(timestamp);
      host.setCamera(camera.camera());
    },
    afterRender(report) {
      updateAttributions();
      for (const listener of frameListeners) listener(camera.camera(), report);
    },
    onError: config.onError,
  });
  const initialized = host.ready();
  // Let ready() report setup errors once.
  void initialized.catch(() => loop?.dispose());
  invalidate();

  return {
    host,
    /**
     * Wait for the device and resource budgets. Dispose on failure.
     * Disposing before setup finishes raises `AbortError`.
     */
    ready: () => initialized,
    addProjectedImage: projectors.add,
    add<Value>(
      content: SceneContent<Value>,
      id = "member-" + nextId++,
    ): StreamingSceneMember<Value> {
      if (disposed) throw new Error("The streaming scene is disposed");
      const abort = new AbortController();
      const state = {
        abort,
        visible: true,
        mounted: undefined as MountedContent<Value> | undefined,
        close() {
          if (abort.signal.aborted) return;
          abort.abort();
          state.mounted?.release();
          members.delete(state);
          invalidate();
        },
      };
      members.add(state);
      const ready = Promise.resolve()
        .then(() => {
          abort.signal.throwIfAborted();
          return content.mount({
            id,
            host,
            projectedImages: projectors.views,
            frame: config.frame,
            assets,
            splatQuality: config.splatQuality,
            signal: abort.signal,
            onError: config.onError,
            tilesetWorkers: () =>
              (workers ??= new DecodeWorkerPool({
                workerUrl: assets.tilesetWorker,
              })),
          });
        })
        .then((mounted) => {
          if (abort.signal.aborted) {
            mounted.release();
            abort.signal.throwIfAborted();
          }
          state.mounted = mounted;
          mounted.setActive(state.visible);
          invalidate();
          return mounted.value;
        });
      void ready.catch((error: unknown) => {
        if (!abort.signal.aborted) {
          state.close();
          config.onError?.(error);
        }
      });
      return {
        ready,
        setVisible(visible) {
          state.visible = visible;
          state.mounted?.setActive(visible);
          invalidate();
        },
        release: state.close,
      };
    },
    navigation: {
      ...camera,
      fit(...args: Parameters<typeof camera.fit>) {
        for (const state of members) state.mounted?.resetCameraHistory?.();
        camera.fit(...args);
      },
      flyTo(target: GeographicPosition | SceneExtent) {
        if ("center" in target) return camera.flyTo(target);
        const center = geodeticToScene(
          config.frame,
          geodeticFromDegrees(target.lon, target.lat, 0),
        );
        const { projection } = camera.camera();
        const tangent = Math.min(
          projection.cx / projection.fx,
          (projection.viewport[2] - projection.cx) / projection.fx,
          projection.cy / projection.fy,
          (projection.viewport[3] - projection.cy) / projection.fy,
        );
        camera.flyTo({
          center,
          radius:
            (Math.max(0, target.height) * Math.sin(Math.atan(tangent))) / 1.05,
        });
      },
    },
    engine() {
      for (const state of members)
        if (state.visible && state.mounted?.engine) return state.mounted.engine;
    },
    stats: () => ({
      cacheBytes: host.resources.cache.bytes,
      cacheLimitBytes: host.resources.cache.maxBytes,
      cacheOverageBytes: Math.max(
        0,
        host.resources.cache.bytes - host.resources.cache.maxBytes,
      ),
      cacheBytesByMember: host.resources.cache.bytesByMember(),
      ignoredExtensions: visibleWarnings("ignoredExtensions"),
      unsupportedStyleFeatures: visibleWarnings("unsupportedStyleFeatures"),
      gpuBackingBytes: host.gpuBackingBytes(),
      requests: host.resources.requests.stats(),
      gpu: host.gpuTelemetry(),
      loop: loop?.stats(),
    }),
    setEyeDomeLighting: host.setEyeDomeLighting,
    setBudgets(next: DeviceBudgets) {
      host.setBudgets(next);
      for (const state of members)
        state.mounted?.setPointBudget?.(next.budgets.points);
    },
    attributions: () => attributions,
    onAttributionsChanged(listener: (credits: readonly Attribution[]) => void) {
      attributionListeners.add(listener);
      return () => {
        attributionListeners.delete(listener);
      };
    },
    onFrame(listener: (camera: SceneCamera, report: FrameReport) => void) {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    onPresentation(
      listener: (timestamp: number, interval: number | null) => void,
    ) {
      presentationListeners.add(listener);
      return () => {
        presentationListeners.delete(listener);
      };
    },
    invalidate,
    dispose() {
      if (disposed) return;
      disposed = true;
      loop?.dispose();
      resize.disconnect();
      camera.dispose();
      for (const state of members) state.close();
      workers?.dispose();
      frameListeners.clear();
      presentationListeners.clear();
      attributionListeners.clear();
      googleAttribution?.dispose();
      host.dispose();
    },
  };
};

export type StreamingScene = ReturnType<typeof createStreamingScene>;

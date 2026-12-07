import type { SelectionCamera } from "../core/selectionCamera";
import { safeCall } from "../core/observers";
import { createLodController, type LodController } from "./controller";
import type { PointPresentation } from "./pointPresentation";
import { createRendererAdapter, type RendererAdapter } from "./rendererAdapter";
import {
  occlusionFromPick,
  type Allocation,
  type StreamedWorkInputs,
  type MemberPickResult,
  type OcclusionResult,
  type SceneWorkMember,
  type StreamedMember,
  type StreamedMemberContext,
} from "../core/streamedMember";
import type { TileSource } from "./tileSource";
import {
  ResourcePolicyError,
  resourcePolicyError,
  type MemoryDomain,
} from "../core/memoryResources";

export const DEFAULT_FIXED_POINT_BUDGET = 2_000_000;
export type PointCloudMemberConfig = {
  readonly source: TileSource;
  readonly pointCount?: number;
  readonly presentation: PointPresentation;
  readonly pointBudget?: number;
  readonly refinementCutoffPx?: number;
  readonly selectionDelayMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly onResourceState?: (
    state: PointCloudMemberStats["resourceState"],
  ) => void;
};

export type PointCloudMemberStats = {
  readonly kind: "pointCloud";
  /** Explicit/default point ceiling, before camera demand and page memory. */
  readonly configuredPointCeiling: number | null;
  readonly fullPointCeiling: number;
  readonly allocation: Allocation;
  readonly controller: ReturnType<LodController["stats"]>;
  readonly renderer: ReturnType<RendererAdapter["stats"]>;
  readonly resourceState:
    | { readonly status: "ready" }
    | {
        readonly status: "blocked";
        readonly domain: MemoryDomain;
        readonly requestedBytes: number;
        readonly limitBytes: number;
        readonly retryable: boolean;
      }
    | {
        readonly status: "error";
        readonly errorName: string;
        readonly message: string;
      };
};

const pointCountOf = (config: PointCloudMemberConfig): number => {
  const stated = config.pointCount ?? config.source.metadata().pointCount;
  return Number.isFinite(stated) && stated >= 0 ? Math.floor(stated) : 0;
};

const configuredCeiling = (config: PointCloudMemberConfig): number =>
  config.pointBudget ?? DEFAULT_FIXED_POINT_BUDGET;

export const createPointCloudMember = (
  context: StreamedMemberContext,
  initialConfig: PointCloudMemberConfig,
): { stats(): PointCloudMemberStats } & StreamedMember<SelectionCamera> &
  SceneWorkMember => {
  let config = initialConfig;
  let active = true;
  let disposed = false;
  let resourceState: PointCloudMemberStats["resourceState"] = {
    status: "ready",
  };
  const setResourceState = (
    next: PointCloudMemberStats["resourceState"],
  ): void => {
    resourceState = next;
    safeCall(() => config.onResourceState?.(next));
    context.onWorkChange?.();
  };
  let lastAvailability = context.memory.availability();
  let lastPolicy = context.memory.policyRevision();
  let retryOnAvailability = false;
  const onPolicyRefusal = (error: ResourcePolicyError): void => {
    retryOnAvailability = error.retryable;
    setResourceState({
      status: "blocked",
      domain: error.domain,
      requestedBytes: error.requestedBytes,
      limitBytes: error.limitBytes,
      retryable: error.retryable,
    });
    lastAvailability = context.memory.availability();
    queueMicrotask(() => {
      lastAvailability = context.memory.availability();
    });
    context.onWorkChange?.();
  };
  const memory = context.memory.createOwner({
    reclaim(domain) {
      if (domain === "cpu") controller.trimCache(0);
      adapter.trimReuse();
    },
  });
  let allocation: Allocation = {
    memoryBudgetBytes: 0,
  };

  const report = (error: unknown): void => {
    resourceState = {
      status: "error",
      errorName: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    };
    safeCall(() => config.onResourceState?.(resourceState));
    safeCall(() => config.onError?.(error));
    context.onWorkChange?.();
  };
  const adapter = createRendererAdapter({
    renderer: context.renderer as {
      addActor(actor: unknown): void;
      removeActor(actor: unknown): void;
    },
    scheduleRender: context.scheduleRender,
    devicePixelRatio: context.devicePixelRatio,
    visible: active,
    memory,
    submissions: context.submissions,
    onWorkChange: context.onWorkChange,
    onError: report,
    onTileError: ({ key, tile }, error) => {
      controller.failRealization(key, tile);
      const refusal = resourcePolicyError(error);
      if (refusal) onPolicyRefusal(refusal);
      else report(error);
    },
  });
  const controller = createLodController({
    source: config.source,
    onTiles(batch) {
      try {
        adapter.applyBatch(batch);
      } catch (error) {
        report(error);
      }
    },
    onDrawPlan: adapter.applyDrawPlan,
    presentedTiles: adapter.presentedTiles,
    // The submission scheduler requests a paint only when work can publish.
    scheduleRender: () => {},
    onWorkChange: context.onWorkChange,
    onPointDiameterCssPx: adapter.setPointDiameterCssPx,
    active,
    pointBudget: configuredCeiling(config),
    memoryBudgetBytes: 0,
    memory,
    reserveRenderer: adapter.reserveTile,
    onPolicyRefusal,
    onError: report,
    presentation: config.presentation,
    refinementCutoffPx: config.refinementCutoffPx,
    selectionDelayMs: config.selectionDelayMs,
  });

  const fullCeiling = (memoryCeilingPoints: number): number =>
    Math.max(
      0,
      Math.min(
        pointCountOf(config),
        configuredCeiling(config),
        memoryCeilingPoints,
      ),
    );

  const applyPointAllocation = (next: Allocation): void => {
    allocation = next;
    adapter.setResourceCeilingBytes(next.memoryBudgetBytes);
    const demand = controller.workInputs().memoryDemand;
    if (
      active &&
      demand.desiredBytes > 0 &&
      demand.minimumBytes > next.memoryBudgetBytes
    ) {
      onPolicyRefusal(
        new ResourcePolicyError(
          "renderer",
          demand.minimumBytes,
          next.memoryBudgetBytes,
        ),
      );
      if (adapter.workState().submittedBytes > 0) return;
    } else if (
      resourceState.status === "blocked" &&
      resourceState.domain === "renderer"
    ) {
      setResourceState({ status: "ready" });
      controller.retryMemory();
    }
    controller.setMemoryBudgetBytes(next.memoryBudgetBytes);
    controller.setPointBudget(configuredCeiling(config));
  };

  return {
    setCamera: controller.setCamera,

    setSceneCamera(camera) {
      if (disposed) return;
      adapter.setDevicePixelRatio(camera.devicePixelRatio);
      controller.setCamera(camera);
    },

    setModelMatrix(matrix) {
      if (disposed) return;
      controller.setModelMatrix(matrix);
      adapter.setBaseMatrix(matrix);
    },

    setDevicePixelRatio(devicePixelRatio) {
      if (!disposed) adapter.setDevicePixelRatio(devicePixelRatio);
    },

    setActive(nextActive) {
      if (disposed || active === nextActive) return;
      active = nextActive;
      controller.setActive(nextActive);
      adapter.setVisible(nextActive);
    },

    setConfig(kindConfig) {
      if (disposed) return;
      const next = kindConfig as PointCloudMemberConfig;
      if (next.source !== config.source) {
        adapter.clearTiles();
        controller.setSource(next.source);
      }
      config = next;
      controller.setPresentation(config.presentation);
      controller.setRefinementCutoffPx(config.refinementCutoffPx ?? 1);
      applyPointAllocation(allocation);
    },

    beginInteraction: controller.beginInteraction,
    endInteraction: controller.endInteraction,
    prepareFrame() {
      const next = context.memory.availability();
      const policy = context.memory.policyRevision();
      const policyChanged = policy !== lastPolicy;
      lastPolicy = policy;
      if (
        !disposed &&
        active &&
        (policyChanged || (retryOnAvailability && next !== lastAvailability)) &&
        resourceState.status === "blocked"
      ) {
        lastAvailability = next;
        setResourceState({ status: "ready" });
        controller.retryMemory();
        lastAvailability = context.memory.availability();
      }
    },

    workInputs(): StreamedWorkInputs {
      const narrow = controller.workInputs();
      const renderer = adapter.workState();
      return {
        work: {
          // Backoff remains one logical obligation even when physical counts
          // are temporarily zero.
          operations:
            renderer.pendingJobs +
            (narrow.workPending
              ? Math.max(
                  1,
                  narrow.physicalTileOperations +
                    narrow.physicalHierarchyOperations,
                )
              : 0),
          progressSerial: narrow.workRevision + renderer.workRevision,
        },
        physicalTileOperations: narrow.physicalTileOperations,
        physicalHierarchyOperations: narrow.physicalHierarchyOperations,
        residentBytes: renderer.gpuResidentBytes,
        memoryDemand: narrow.memoryDemand,
      };
    },

    applyAllocation(next) {
      if (!disposed) applyPointAllocation(next);
    },

    pick(view, cssX, cssY): MemberPickResult | null {
      return controller.pickPoint(view, cssX, cssY);
    },

    occlusionDepth(view, cssX, cssY): OcclusionResult | null {
      return occlusionFromPick(controller.pickPoint(view, cssX, cssY));
    },

    stats(): PointCloudMemberStats {
      return {
        kind: "pointCloud",
        configuredPointCeiling: Number.isFinite(configuredCeiling(config))
          ? configuredCeiling(config)
          : null,
        fullPointCeiling: fullCeiling(
          controller.workInputs().memoryCeilingPoints,
        ),
        allocation,
        controller: controller.stats(),
        renderer: adapter.stats(),
        resourceState,
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      controller.dispose();
      adapter.dispose();
      memory.close();
    },
  };
};

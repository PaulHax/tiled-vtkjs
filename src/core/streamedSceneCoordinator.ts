import { copyCameraView, sameCameraView, type CameraView } from "./camera";
import { sameMatrix, type Mat16 } from "./mat4";
import type { MemoryPool, MemoryPoolMember } from "./memoryPool";
import { createMotionSignal, type MotionState } from "./motionSignal";
import { finiteNonNegative, wholeAtLeast } from "./numeric";
import {
  createSubmissionFrameBudget,
  createSubmissionScheduler,
  type SubmissionScheduler,
} from "./submissionScheduler";
import type {
  StreamedWorkInputs,
  SceneStreamedMemberContext,
  StreamedMember,
  StreamedMemberContext,
  StreamedWorkMember,
} from "./streamedMember";

export type StreamedMemberRegistrationOptions = {
  readonly id?: string;
  readonly active?: boolean;
};

export type StreamedWorkRegistration = {
  setActive(active: boolean): void;
  release(): void;
};

export type StreamedMemberRegistration = StreamedWorkRegistration & {
  setCamera(view: CameraView): void;
  setModelMatrix(matrix: Mat16 | null): void;
  setDevicePixelRatio(devicePixelRatio: number): void;
  setConfig(kindConfig: object): void;
};

export type StreamedSceneCoordinatorOptions = {
  readonly scheduleRender: () => void;
  readonly schedulePreparation?: () => void;
  readonly memory: MemoryPool;
  readonly devicePixelRatio?: number;
  readonly maxUploadBytesPerFrame?: number;
  readonly maxUploadBytesPerInteractionFrame?: number;
  readonly now?: () => number;
};

export type StreamedCoordinatorMemberStats = {
  readonly id: string | null;
  readonly active: boolean;
  readonly work: StreamedWorkInputs;
  readonly memoryBudgetBytes: number;
};

export type StreamedSceneCoordinatorStats = {
  readonly motion: MotionState;
  readonly workPending: boolean;
  readonly submissions: ReturnType<SubmissionScheduler["stats"]>;
  readonly stalledMembers: readonly string[];
  readonly members: readonly StreamedCoordinatorMemberStats[];
};

export type StreamedSceneCoordinator = {
  readonly submissions: SubmissionScheduler;
  workContext(): SceneStreamedMemberContext;
  registerWork(
    member: StreamedWorkMember,
    options?: StreamedMemberRegistrationOptions,
  ): StreamedWorkRegistration;
  context(renderer: unknown, devicePixelRatio?: number): StreamedMemberContext;
  register(
    member: StreamedMember,
    options?: StreamedMemberRegistrationOptions,
  ): StreamedMemberRegistration;
  cameraChanged(): void;
  motion(): MotionState;
  beginInteraction(): void;
  endInteraction(): void;
  prepareFrame(
    frameSerial: number,
    pageFrame?: number,
    prepareLayers?: () => void,
  ): void;
  prepareWork(pageFrame: number): void;
  needsFrame(): boolean;
  stats(): StreamedSceneCoordinatorStats;
  dispose(): void;
};

type MemberState = {
  readonly member: StreamedWorkMember;
  readonly id: string | null;
  active: boolean;
  memoryMember: MemoryPoolMember | null;
  inputs: StreamedWorkInputs;
  memoryBudgetBytes: number;
  lastProgressSerial: number;
  lastProgressAt: number;
  stalled: boolean;
  stallReported: boolean;
};

const EMPTY_INPUTS: StreamedWorkInputs = {
  work: { operations: 0, progressSerial: 0 },
  physicalTileOperations: 0,
  physicalHierarchyOperations: 0,
  residentBytes: 0,
};
const usableNonNegative = (value: number): number =>
  finiteNonNegative(value) ? value : 0;

const normalizeInputs = (inputs: StreamedWorkInputs): StreamedWorkInputs => ({
  work: {
    operations: Math.floor(usableNonNegative(inputs.work.operations)),
    progressSerial: Math.floor(usableNonNegative(inputs.work.progressSerial)),
  },
  physicalTileOperations: Math.floor(
    usableNonNegative(inputs.physicalTileOperations),
  ),
  physicalHierarchyOperations: Math.floor(
    usableNonNegative(inputs.physicalHierarchyOperations),
  ),
  residentBytes: Math.floor(usableNonNegative(inputs.residentBytes)),
  ...(inputs.memoryDemand
    ? {
        memoryDemand: {
          minimumBytes: usableNonNegative(inputs.memoryDemand.minimumBytes),
          desiredBytes:
            inputs.memoryDemand.desiredBytes === Number.POSITIVE_INFINITY
              ? Number.POSITIVE_INFINITY
              : usableNonNegative(inputs.memoryDemand.desiredBytes),
        },
      }
    : {}),
});

const STALL_WINDOW_MS = 4_000;

const preparationBudgets = new WeakMap<
  MemoryPool,
  ReturnType<typeof createSubmissionFrameBudget>
>();

export const createStreamedSceneCoordinator = (
  options: StreamedSceneCoordinatorOptions,
): StreamedSceneCoordinator => {
  const memory = options.memory;
  const interactionUploadBytes =
    options.maxUploadBytesPerInteractionFrame === undefined
      ? undefined
      : wholeAtLeast(
          "maxUploadBytesPerInteractionFrame",
          options.maxUploadBytesPerInteractionFrame,
          1,
        );
  let budget = preparationBudgets.get(memory);
  if (!budget) {
    budget = createSubmissionFrameBudget(options.maxUploadBytesPerFrame);
    preparationBudgets.set(memory, budget);
  } else if (
    options.maxUploadBytesPerFrame !== undefined &&
    options.maxUploadBytesPerFrame !== budget.maxBytes
  ) {
    throw new RangeError(
      "views sharing a memory pool must use the same upload budget",
    );
  }
  const requestPreparation =
    options.schedulePreparation ?? options.scheduleRender;
  const submissions = createSubmissionScheduler({
    scheduleRender: options.scheduleRender,
    schedulePreparation: options.schedulePreparation,
    budget,
  });
  const members = new Set<MemberState>();
  let disposed = false;
  const now = options.now ?? Date.now;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPreparedFrameSerial = -1;
  let lastPreparedPageFrame: number | undefined;
  const motion = createMotionSignal(options.now);
  let interactionDepth = 0;
  let checkQueued = false;
  let preparedAvailability = memory.availability();

  const updateStalls = (): void => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = null;
    const checkedAt = now();
    let nextStallDelay = Number.POSITIVE_INFINITY;
    for (const state of members) {
      const operations =
        state.inputs.work.operations +
        state.inputs.physicalTileOperations +
        state.inputs.physicalHierarchyOperations;
      if (!state.active || operations === 0) {
        state.lastProgressSerial = state.inputs.work.progressSerial;
        state.lastProgressAt = checkedAt;
        state.stalled = false;
        state.stallReported = false;
        continue;
      }
      if (state.inputs.work.progressSerial !== state.lastProgressSerial) {
        state.lastProgressSerial = state.inputs.work.progressSerial;
        state.lastProgressAt = checkedAt;
        state.stalled = false;
        state.stallReported = false;
      }
      const remaining = STALL_WINDOW_MS - (checkedAt - state.lastProgressAt);
      if (remaining <= 0) {
        state.stalled = true;
        if (!state.stallReported) {
          state.stallReported = true;
          state.member.onStall?.(
            new Error(
              `streamed member ${state.id ?? "<unnamed>"} made no progress for ${STALL_WINDOW_MS} ms`,
            ),
          );
        }
      } else {
        nextStallDelay = Math.min(nextStallDelay, remaining);
      }
    }
    if (Number.isFinite(nextStallDelay)) {
      stallTimer = setTimeout(
        markStale,
        Math.max(1, Math.ceil(nextStallDelay)),
      );
    }
  };

  const observe = () => {
    for (const state of members) {
      state.inputs = state.active
        ? normalizeInputs(state.member.workInputs())
        : EMPTY_INPUTS;
      state.memoryMember?.update({
        residentBytes: state.inputs.residentBytes,
        minimumBytes: state.inputs.memoryDemand?.minimumBytes ?? 0,
        desiredBytes: state.inputs.memoryDemand?.desiredBytes ?? Infinity,
      });
    }
    updateStalls();
  };

  const budgetFor = (state: MemberState) =>
    state.memoryMember?.budgetBytes() ?? 0;
  const allocationsOutdated = () => {
    for (const state of members)
      if (state.active && state.memoryBudgetBytes !== budgetFor(state))
        return true;
    return false;
  };

  const markStale = () => {
    if (disposed || checkQueued) return;
    checkQueued = true;
    queueMicrotask(() => {
      try {
        if (disposed) return;
        observe();
        if (
          allocationsOutdated() ||
          preparedAvailability !== memory.availability()
        )
          requestPreparation();
      } finally {
        checkQueued = false;
      }
    });
  };

  const prepare = (
    pageFrame: number,
    painting: boolean,
    prepareLayers?: () => void,
  ) => {
    if (disposed) return;
    const first =
      !options.schedulePreparation || lastPreparedPageFrame !== pageFrame;
    if (first) {
      lastPreparedPageFrame = pageFrame;
      preparedAvailability = memory.availability();
      for (const state of members) {
        if (state.active) state.member.prepareFrame();
      }
    }
    prepareLayers?.();
    submissions.prepareFrame(
      pageFrame,
      painting,
      motion.state().moving ? interactionUploadBytes : undefined,
    );
    if (first || submissions.stats().lastFrameAdmittedJobs > 0) observe();
    if (first) {
      for (const state of members) {
        if (!state.active) continue;
        const bytes = budgetFor(state);
        if (bytes !== state.memoryBudgetBytes) {
          state.memoryBudgetBytes = bytes;
          state.member.applyAllocation({ memoryBudgetBytes: bytes });
        }
      }
    }
  };

  const registerWork = (
    member: StreamedWorkMember,
    registration: StreamedMemberRegistrationOptions,
  ): StreamedWorkRegistration => {
    if (disposed) {
      member.dispose();
      return { setActive() {}, release() {} };
    }
    const active = registration.active ?? true;
    const state: MemberState = {
      member,
      id: registration.id ?? null,
      active,
      memoryMember: active ? memory.register(markStale) : null,
      inputs: EMPTY_INPUTS,
      memoryBudgetBytes: -1,
      lastProgressSerial: 0,
      lastProgressAt: now(),
      stalled: false,
      stallReported: false,
    };
    members.add(state);
    member.setActive(active);
    for (let index = 0; index < interactionDepth; index += 1)
      member.beginInteraction();
    markStale();
    return {
      setActive(next) {
        if (!members.has(state) || next === state.active) return;
        state.active = next;
        if (next) state.memoryMember = memory.register(markStale);
        else {
          state.memoryMember?.release();
          state.memoryMember = null;
          state.memoryBudgetBytes = -1;
        }
        member.setActive(next);
        markStale();
        options.scheduleRender();
      },
      release() {
        if (!members.delete(state)) return;
        state.memoryMember?.release();
        member.dispose();
        markStale();
        options.scheduleRender();
      },
    };
  };

  return {
    submissions,
    workContext: () => ({
      memory,
      scheduleRender: options.scheduleRender,
      onWorkChange: markStale,
    }),
    registerWork: (member, registration = {}) =>
      registerWork(member, registration),
    context: (renderer, devicePixelRatio = options.devicePixelRatio ?? 1) => ({
      renderer,
      scheduleRender: options.scheduleRender,
      memory,
      submissions,
      devicePixelRatio,
      onWorkChange: markStale,
    }),
    register(member, registration = {}) {
      const work = registerWork(member, registration);
      let released = false;
      let lastCamera: CameraView | null = null;
      let lastModelMatrix: Mat16 | null = null;
      let modelMatrixSet = false;
      let lastDevicePixelRatio: number | null = null;
      return {
        ...work,
        setCamera(view) {
          if (released || disposed) return;
          if (lastCamera !== null && sameCameraView(lastCamera, view)) return;
          lastCamera = copyCameraView(view);
          member.setCamera(view);
          markStale();
        },
        setModelMatrix(matrix) {
          if (released || disposed) return;
          if (modelMatrixSet && sameMatrix(lastModelMatrix, matrix)) return;
          modelMatrixSet = true;
          lastModelMatrix =
            matrix === null ? null : (Array.from(matrix) as Mat16);
          member.setModelMatrix(matrix);
          markStale();
        },
        setDevicePixelRatio(devicePixelRatio) {
          if (released || disposed) return;
          if (devicePixelRatio === lastDevicePixelRatio) return;
          lastDevicePixelRatio = devicePixelRatio;
          member.setDevicePixelRatio(devicePixelRatio);
        },
        setConfig(kindConfig) {
          if (released || disposed) return;
          member.setConfig(kindConfig);
          markStale();
        },
        setActive(active) {
          if (released || disposed) return;
          work.setActive(active);
        },
        release() {
          released = true;
          work.release();
        },
      };
    },

    cameraChanged: motion.cameraChanged,
    motion: motion.state,
    beginInteraction() {
      if (disposed) return;
      motion.begin();
      interactionDepth += 1;
      for (const state of members) state.member.beginInteraction();
      markStale();
    },
    endInteraction() {
      if (disposed || interactionDepth === 0) return;
      motion.end();
      interactionDepth -= 1;
      for (const state of members) state.member.endInteraction();
      markStale();
    },
    prepareFrame(frameSerial, pageFrame, prepareLayers) {
      if (disposed) return;
      if (!Number.isSafeInteger(frameSerial) || frameSerial < 0) {
        throw new TypeError("frameSerial must be a non-negative safe integer");
      }
      if (frameSerial <= lastPreparedFrameSerial) return;
      lastPreparedFrameSerial = frameSerial;
      // The document timeline is shared by browser work and paint callbacks.
      const timeline = globalThis.document?.timeline?.currentTime;
      prepare(
        pageFrame ?? (typeof timeline === "number" ? timeline : frameSerial),
        true,
        prepareLayers,
      );
    },

    prepareWork: (pageFrame) => prepare(pageFrame, false),

    needsFrame: () =>
      !disposed &&
      !options.schedulePreparation &&
      (submissions.hasPending() ||
        preparedAvailability !== memory.availability() ||
        allocationsOutdated()),

    stats() {
      return {
        motion: motion.state(),
        workPending:
          submissions.hasPending() ||
          [...members].some(
            (state) =>
              state.active &&
              !state.stalled &&
              state.inputs.work.operations > 0,
          ),
        submissions: submissions.stats(),
        stalledMembers: [...members]
          .filter((state) => state.stalled)
          .map((state) => state.id ?? "<unnamed>"),
        members: [...members].map((state) => ({
          id: state.id,
          active: state.active,
          work: state.inputs,
          memoryBudgetBytes: Math.max(0, state.memoryBudgetBytes),
        })),
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (stallTimer !== null) clearTimeout(stallTimer);
      for (const state of members) {
        state.memoryMember?.release();
        state.member.dispose();
      }
      members.clear();
      submissions.dispose();
    },
  };
};

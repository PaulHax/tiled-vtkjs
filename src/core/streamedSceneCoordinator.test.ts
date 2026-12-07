import { describe, expect, it, vi } from "vitest";

import { perspectiveView } from "../../test/helpers";
import type { CameraView } from "./camera";
import type { Mat16 } from "./mat4";
import { createMemoryPool } from "./memoryPool";
import {
  createStreamedSceneCoordinator,
  type StreamedSceneCoordinatorOptions,
} from "./streamedSceneCoordinator";
import type {
  Allocation,
  StreamedWorkInputs,
  MemberPickResult,
  OcclusionResult,
} from "./streamedMember";

const VIEW = perspectiveView();

/**
 * A coordinator over its own small page pool unless a test shares one. Its
 * clock stands still unless a test supplies one, so no member stalls however
 * long a test takes to run.
 */
const makeCoordinator = ({
  totalBytes = 300,
  ...options
}: Partial<StreamedSceneCoordinatorOptions> & {
  readonly totalBytes?: number;
} = {}) =>
  createStreamedSceneCoordinator({
    scheduleRender: vi.fn(),
    memory: createMemoryPool({ totalBytes }),
    now: () => 0,
    ...options,
  });

/** One turn of the event loop, so every queued input check has run. */
const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

const makeMember = (overrides: Partial<StreamedWorkInputs> = {}) => {
  const inputs: StreamedWorkInputs = {
    work: { operations: 0, progressSerial: 0 },
    physicalTileOperations: 0,
    physicalHierarchyOperations: 0,
    residentBytes: 0,
    ...overrides,
  };
  const allocations: Allocation[] = [];
  return {
    allocations,
    setCamera: vi.fn<(view: CameraView) => void>(),
    setModelMatrix: vi.fn<(matrix: Mat16 | null) => void>(),
    setDevicePixelRatio: vi.fn<(devicePixelRatio: number) => void>(),
    setActive: vi.fn<(active: boolean) => void>(),
    setConfig: vi.fn<(config: object) => void>(),
    beginInteraction: vi.fn<() => void>(),
    endInteraction: vi.fn<() => void>(),
    prepareFrame: vi.fn<() => void>(),
    onStall: vi.fn<(error: Error) => void>(),
    workInputs: () => inputs,
    applyAllocation: (allocation: Allocation) => allocations.push(allocation),
    pick: (): MemberPickResult => ({ status: "miss" }),
    occlusionDepth: (): OcclusionResult => ({ status: "clear" }),
    stats: () => ({}),
    dispose: vi.fn<() => void>(),
  };
};

describe("createStreamedSceneCoordinator", () => {
  it("wakes a member when a later member frees renderer capacity during preparation", async () => {
    const memory = createMemoryPool({ totalBytes: 1000 });
    const owner = memory.createOwner();
    const retained = owner.reserveRenderer(500);
    const schedulePreparation = vi.fn();
    const coordinator = makeCoordinator({ memory, schedulePreparation });
    const blocked = makeMember();
    const releasing = makeMember();
    let refined = false;
    blocked.prepareFrame.mockImplementation(() => {
      refined ||= memory.stats().rendererBytes === 0;
    });
    releasing.prepareFrame.mockImplementationOnce(() => retained.release());
    coordinator.register(blocked);
    coordinator.register(releasing);
    await settle();

    schedulePreparation.mockClear();
    coordinator.prepareWork(10);
    expect(refined).toBe(false);
    await settle();
    expect(schedulePreparation).toHaveBeenCalledOnce();

    schedulePreparation.mockClear();
    coordinator.prepareWork(11);
    expect(refined).toBe(true);
    await settle();
    expect(schedulePreparation).not.toHaveBeenCalled();
    coordinator.dispose();
    owner.close();
  });

  it("requests another drain when preparation follows a budget-limited paint", () => {
    let preparationPending = false;
    const coordinator = makeCoordinator({
      schedulePreparation: () => {
        preparationPending = true;
      },
    });
    const member = makeMember();
    coordinator.register(member);
    const { submissions } = coordinator.context({});
    const painted = vi.fn();
    const deferred = vi.fn();
    submissions.enqueue({
      bytes: submissions.stats().maxBytesPerFrame,
      run: painted,
    });
    submissions.enqueue({ bytes: 1, run: deferred });
    expect(preparationPending).toBe(true);

    coordinator.prepareFrame(1, 10);
    expect(painted).toHaveBeenCalledOnce();
    expect(deferred).not.toHaveBeenCalled();
    expect(preparationPending).toBe(true);

    preparationPending = false;
    coordinator.prepareWork(10);
    expect(member.prepareFrame).toHaveBeenCalledOnce();
    expect(deferred).not.toHaveBeenCalled();
    expect(preparationPending).toBe(true);

    coordinator.prepareWork(11);
    expect(deferred).toHaveBeenCalledOnce();
    coordinator.dispose();
  });

  it("owns one memory registration per active member and fans out byte shares", () => {
    const memory = createMemoryPool({ totalBytes: 900 });
    const coordinator = makeCoordinator({ memory });
    const a = makeMember();
    const b = makeMember();
    const aRegistration = coordinator.register(a);
    coordinator.register(b);
    expect(memory.memberCount()).toBe(2);
    coordinator.prepareFrame(1);
    expect(a.allocations.at(-1)?.memoryBudgetBytes).toBe(450);
    expect(b.allocations.at(-1)?.memoryBudgetBytes).toBe(450);
    aRegistration.setActive(false);
    expect(memory.memberCount()).toBe(1);
    coordinator.prepareFrame(2);
    expect(b.allocations.at(-1)?.memoryBudgetBytes).toBe(900);
  });

  it("asks for a frame when a change moves an allocation, and applies it there", async () => {
    const scheduleRender = vi.fn();
    const coordinator = makeCoordinator({ scheduleRender, totalBytes: 1000 });
    const first = makeMember();
    coordinator.register(first);
    await settle();
    expect(scheduleRender).toHaveBeenCalledOnce();
    expect(first.allocations).toHaveLength(0);
    expect(coordinator.needsFrame()).toBe(true);
    coordinator.prepareFrame(1);
    expect(first.allocations.at(-1)?.memoryBudgetBytes).toBe(1000);
    expect(coordinator.needsFrame()).toBe(false);

    scheduleRender.mockClear();
    const second = makeMember();
    coordinator.register(second);
    await settle();
    expect(scheduleRender).toHaveBeenCalledOnce();
    expect(first.allocations.at(-1)?.memoryBudgetBytes).toBe(1000);
    coordinator.prepareFrame(2);
    expect(first.allocations.at(-1)?.memoryBudgetBytes).toBe(500);
    expect(second.allocations.at(-1)?.memoryBudgetBytes).toBe(500);
    expect(coordinator.needsFrame()).toBe(false);
    coordinator.dispose();
  });

  it("reads no member and applies nothing when asked for stats", () => {
    const coordinator = makeCoordinator();
    const member = makeMember();
    const inputs = member.workInputs();
    let demand = 1;
    let reads = 0;
    member.workInputs = () => {
      reads += 1;
      return { ...inputs, work: { operations: demand, progressSerial: 0 } };
    };
    coordinator.register(member);
    coordinator.prepareFrame(1);
    const readsBefore = reads;
    const applied = member.allocations.length;
    demand = 2;
    const stats = coordinator.stats();
    coordinator.stats();
    expect(reads).toBe(readsBefore);
    expect(member.allocations).toHaveLength(applied);
    expect(stats.members[0]?.work.work.operations).toBe(1);
    coordinator.dispose();
  });

  it("keeps camera/model/DPR/config member-specific and drains shared submissions", () => {
    const order: string[] = [];
    const coordinator = makeCoordinator();
    const member = makeMember();
    const other = makeMember();
    member.prepareFrame.mockImplementation(() => order.push("member"));
    const registration = coordinator.register(member);
    coordinator.register(other);
    coordinator.context({}, 1).submissions.enqueue({
      bytes: 1,
      run: () => order.push("submission"),
    });
    registration.setCamera(VIEW);
    registration.setCamera({ ...VIEW });
    registration.setModelMatrix(null);
    registration.setModelMatrix(null);
    registration.setDevicePixelRatio(2);
    registration.setDevicePixelRatio(2);
    registration.setConfig({ revision: "next" });
    coordinator.beginInteraction();
    coordinator.endInteraction();
    coordinator.prepareFrame(1);
    coordinator.prepareFrame(1);
    expect(order).toEqual(["member", "submission"]);
    expect(member.setCamera).toHaveBeenCalledWith(VIEW);
    expect(member.setCamera).toHaveBeenCalledOnce();
    expect(member.setModelMatrix).toHaveBeenCalledWith(null);
    expect(member.setModelMatrix).toHaveBeenCalledOnce();
    expect(member.setDevicePixelRatio).toHaveBeenCalledWith(2);
    expect(member.setDevicePixelRatio).toHaveBeenCalledOnce();
    expect(member.setConfig).toHaveBeenCalledWith({ revision: "next" });
    expect(other.setCamera).not.toHaveBeenCalled();
    expect(other.setModelMatrix).not.toHaveBeenCalled();
    expect(other.setDevicePixelRatio).not.toHaveBeenCalled();
    expect(member.beginInteraction).toHaveBeenCalledOnce();
    expect(member.endInteraction).toHaveBeenCalledOnce();
    coordinator.dispose();
    expect(member.dispose).toHaveBeenCalledOnce();
  });

  it("limits uploads through repeated camera changes and restores the still budget", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    let now = 0;
    const coordinator = makeCoordinator({
      now: () => now,
      maxUploadBytesPerFrame: 24,
      maxUploadBytesPerInteractionFrame: 8,
    });
    const paint = (frame: number, ms: number, moved: boolean) => {
      now = ms;
      if (moved) coordinator.cameraChanged();
      coordinator.prepareFrame(frame);
    };
    const published: number[] = [];
    const upload = (id: number) =>
      coordinator.submissions.enqueue({
        bytes: 8,
        run: () => published.push(id),
      });

    try {
      paint(1, 0, false);
      upload(1);
      upload(2);
      paint(2, 1000, false);
      expect(published).toEqual([1, 2]);

      upload(3);
      upload(4);
      upload(5);
      upload(6);
      paint(3, 1016, true);
      expect(published).toEqual([1, 2, 3]);
      paint(4, 1116, false);
      expect(published).toEqual([1, 2, 3, 4]);
      paint(5, 1137, false);
      expect(published).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
      coordinator.dispose();
      vi.useRealTimers();
    }
  });

  it("replays held interaction depth to members registered mid-gesture", () => {
    const coordinator = makeCoordinator();
    coordinator.beginInteraction();
    coordinator.beginInteraction();
    const member = makeMember();
    coordinator.register(member);
    expect(member.beginInteraction).toHaveBeenCalledTimes(2);
    expect(member.endInteraction).not.toHaveBeenCalled();
    coordinator.endInteraction();
    expect(member.endInteraction).toHaveBeenCalledOnce();
    coordinator.endInteraction();
    expect(member.endInteraction).toHaveBeenCalledTimes(2);
    coordinator.dispose();
  });

  it("compares camera snapshots rather than aliases restated by the host", () => {
    const coordinator = makeCoordinator();
    const member = makeMember();
    const registration = coordinator.register(member);
    const mutable = {
      ...VIEW,
      position: [...VIEW.position] as [number, number, number],
      viewProj: Array.from(VIEW.viewProj) as Mat16,
    };
    registration.setCamera(mutable);
    registration.setCamera(mutable);
    mutable.position[0] = 1;
    registration.setCamera(mutable);
    expect(member.setCamera).toHaveBeenCalledTimes(2);
    coordinator.dispose();
  });

  it("propagates retry-aware member workPending through the coordinator context", async () => {
    let workPending = true;
    const member = makeMember();
    member.workInputs = () => ({
      work: { operations: workPending ? 1 : 0, progressSerial: 0 },
      physicalTileOperations: 0,
      physicalHierarchyOperations: 0,
      residentBytes: 0,
    });
    const coordinator = makeCoordinator();
    coordinator.register(member);
    await settle();
    expect(coordinator.stats().workPending).toBe(true);
    workPending = false;
    coordinator.context({}).onWorkChange?.();
    await settle();
    expect(coordinator.stats().workPending).toBe(false);
    coordinator.dispose();
  });

  it("quarantines a member with unchanged progress without freezing the healthy view", async () => {
    let now = 0;
    const hung = makeMember({
      work: { operations: 1, progressSerial: 7 },
      physicalTileOperations: 1,
    });
    const coordinator = makeCoordinator({ now: () => now });
    coordinator.register(makeMember(), {
      id: "healthy",
    });
    coordinator.register(hung, { id: "hung" });
    await settle();
    expect(!coordinator.stats().workPending).toBe(false);

    now = 4_001;
    coordinator.context({}).onWorkChange?.();
    await settle();
    expect(coordinator.stats()).toMatchObject({
      stalledMembers: ["hung"],
      workPending: false,
    });
    expect(hung.onStall).toHaveBeenCalledOnce();

    coordinator.context({}).onWorkChange?.();
    await settle();
    expect(hung.onStall).toHaveBeenCalledOnce();
    coordinator.dispose();
  });

  it("shares submission allowance on one page frame and rotates the first paint grant", () => {
    const memory = createMemoryPool({ totalBytes: 1_000 });
    const first = makeCoordinator({ memory });
    const second = makeCoordinator({ memory });
    const contextA = first.context({});
    const contextB = second.context({});
    const frameBytes = contextA.submissions.stats().maxBytesPerFrame;
    const log: string[] = [];
    let boundContext = "";
    const enqueue = (context: typeof contextA, view: string) =>
      context.submissions.enqueue({
        bytes: frameBytes,
        run: () => log.push(`${view}:${boundContext}`),
      });
    enqueue(contextA, "A");
    enqueue(contextA, "A");
    enqueue(contextB, "B");

    boundContext = "A";
    first.prepareFrame(10, 100);
    boundContext = "B";
    second.prepareFrame(1, 100);
    expect(log).toEqual(["A:A"]);
    boundContext = "A";
    first.prepareFrame(11, 116);
    expect(log).toEqual(["A:A"]);
    boundContext = "B";
    second.prepareFrame(2, 116);
    expect(log).toEqual(["A:A", "B:B"]);
    boundContext = "A";
    first.prepareFrame(12, 132);
    expect(log).toEqual(["A:A", "B:B", "A:A"]);

    first.dispose();
    second.dispose();
  });

  it("shares one page pool across independent view coordinators", () => {
    const memory = createMemoryPool({ totalBytes: 1_000 });
    const first = makeCoordinator({ memory });
    const second = makeCoordinator({ memory });
    const firstMember = makeMember();
    const secondMember = makeMember();
    first.register(firstMember);
    second.register(secondMember);
    expect(memory.memberCount()).toBe(2);
    first.prepareFrame(1);
    second.prepareFrame(1);
    expect(firstMember.allocations.at(-1)?.memoryBudgetBytes).toBe(500);
    expect(secondMember.allocations.at(-1)?.memoryBudgetBytes).toBe(500);
    first.dispose();
    second.prepareFrame(2);
    expect(secondMember.allocations.at(-1)?.memoryBudgetBytes).toBe(1_000);
    second.dispose();
  });
});

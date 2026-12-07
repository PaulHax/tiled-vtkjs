import {
  createMemoryPool,
  defaultMemoryBudgetBytes,
  type MemoryPool,
  type MemoryPoolOptions,
  type StreamedMember,
} from "../../../src/core";
import { IDENTITY } from "../../../src/core/mat4";
import type { StreamedWorkRegistration } from "../../../src/core/streamedSceneCoordinator";
import { createPointCloudMember } from "../../../src/points/vtk";
import { createWebGpuTiles3dMember } from "../../../src/tiles3d/vtk";
import { createSceneHost, lookAt, type SceneCamera } from "../../../src/webgpu";
import { createDecodeWorkers, decodeWasmUrls } from "../scene/decodeAssets";

const parameters = new URLSearchParams(location.search);
const budget =
  Number(parameters.get("budget") ?? defaultMemoryBudgetBytes() / 1048576) *
  1048576;
const allowances = JSON.parse(parameters.get("allowances") ?? "null") as
  | number[]
  | null;
let registered = 0;
const shared = createMemoryPool({
  totalBytes: budget,
  ...(parameters.has("work")
    ? { workBytes: Number(parameters.get("work")) }
    : {}),
  ...(parameters.has("cpu") ? { cpuBytes: Number(parameters.get("cpu")) } : {}),
  ...(parameters.has("transition")
    ? { transitionBytes: Number(parameters.get("transition")) }
    : {}),
});
const memory: MemoryPool =
  allowances === null
    ? shared
    : {
        ...shared,
        register(onChange) {
          const bytes = allowances[registered++]! * 1048576;
          return { ...shared.register(onChange), budgetBytes: () => bytes };
        },
        memberCount: () => registered,
      };
if (allowances && allowances.reduce((a, b) => a + b, 0) * 1048576 > budget)
  throw new Error("Fixture allowances exceed the aggregate budget");
if (parameters.get("views") === "2")
  document.querySelector<HTMLElement>("#viewer")!.style.height = "45vh";
const viewer = document.querySelector<HTMLElement>("#viewer")!;
const errors: string[] = [];
const timings: { cpu: number[] } = { cpu: [] };
const workers = createDecodeWorkers(memory.admission);
const createView = (container: HTMLElement) => {
  let distance = 15;
  let camera: SceneCamera;
  let paints = 0;
  let dirty = false;
  let pending = false;
  let frame = 0;
  const draw = async () => {
    frame = 0;
    pending = true;
    dirty = false;
    try {
      camera = lookAt(
        [distance * 0.25, -distance * 0.433, distance * 0.866],
        [0, 0, 0],
        [0, 0, 1],
        {
          viewportCssPx: [container.clientWidth, container.clientHeight],
          devicePixelRatio: window.devicePixelRatio,
        },
      );
      view.setCamera(camera);
      const report = await view.renderFrame();
      paints = report.frame;
      timings.cpu.push(report.cpuSubmitMs);
      if (container === viewer) {
        const state = snapshot();
        document.querySelector("#status")!.textContent =
          `Drawn tiles: ${state.drawn}; budget: ${budget / 1048576} MiB; ${state.settled ? "settled" : "working"}`;
      }
      dirty ||= report.uploadsPending;
    } catch (error) {
      document.querySelector("#status")!.textContent = String(error);
      errors.push(String(error));
    } finally {
      pending = false;
      if (dirty) scheduleRender();
    }
  };
  const scheduleRender = () => {
    dirty = true;
    if (!pending && !frame) frame = requestAnimationFrame(() => void draw());
  };
  const view = createSceneHost({ container, memory, scheduleRender });
  const resize = new ResizeObserver(scheduleRender);
  resize.observe(container);
  const dispose = () => {
    resize.disconnect();
    cancelAnimationFrame(frame);
    view.dispose();
  };
  return {
    view,
    dispose,
    scheduleRender,
    camera: () => camera,
    paintCount: () => paints,
    lookAt(next: number) {
      distance = next;
      scheduleRender();
    },
  };
};
const host = createView(viewer);
const hosts = [host];
if (parameters.get("views") === "2") {
  const second = document.createElement("div");
  second.id = "viewer-2";
  second.style.height = "45vh";
  viewer.after(second);
  hosts.push(createView(second));
}
window.addEventListener(
  "pagehide",
  () => {
    for (const item of hosts) item.dispose();
    workers.dispose();
  },
  { once: true },
);
let nextId = 0;
const delayed: (() => void)[] = [];
const members: {
  id: string;
  asset: string;
  member: Pick<StreamedMember<SceneCamera>, "pick" | "stats">;
  registration: StreamedWorkRegistration;
  view: number;
}[] = [];
const add = (asset: string, view = 0): string => {
  const ownerHost = hosts[view]!;
  const context = ownerHost.view.memberContext();
  const memberContext =
    asset === "allocation-failure"
      ? {
          ...context,
          renderer: {
            addActor() {
              throw new RangeError("Array buffer allocation failed (injected)");
            },
            removeActor() {},
          },
        }
      : context;
  const member =
    asset === "points" || asset === "delayed-points"
      ? createPointCloudMember(memberContext, {
          source: {
            metadata: () => ({ pointCount: 16 }),
            nodes: async () => [
              {
                key: { level: 0, x: 0, y: 0, z: 0 },
                pointCount: 16,
                bounds: { min: [-1, -1, 0], max: [1, 1, 1] },
                spacing: 1,
                children: [],
              },
            ],
            loadTile: async () => {
              if (asset === "delayed-points")
                await new Promise<void>((resolve) => delayed.push(resolve));
              return {
                origin: [0, 0, 1],
                positions: new Float32Array(
                  Array.from({ length: 48 }, (_, i) =>
                    i % 3 === 2 ? 0 : (i % 12) / 12 - 0.5,
                  ),
                ),
                rgb: new Uint8Array(
                  Array.from({ length: 48 }, (_, i) => (i % 3 === 2 ? 255 : 0)),
                ),
                pointCount: 16,
              };
            },
          },
          adaptive: false,
          pointBudget: 16,
          selectionDelayMs: 0,
          presentation: { mode: "fixed", diameterCssPx: 16 },
        })
      : createWebGpuTiles3dMember(
          memberContext,
          {
            endpoint: new URL(
              `/memory-fixtures/${asset === "allocation-failure" ? "large" : asset}`,
              location.href,
            ).href,
            revision: asset,
            tilesetToScene: IDENTITY,
            wasm: decodeWasmUrls(),
            ...(parameters.has("cache")
              ? { cacheBytes: Number(parameters.get("cache")) }
              : {}),
            onError: (error) => errors.push(String(error)),
          },
          workers,
        );
  const id = `asset-${nextId++}`;
  const registration = ownerHost.view.addActorMember(member, {
    id,
    qualityManaged: false,
  });
  members.push({ id, asset, member, registration, view });
  ownerHost.scheduleRender();
  return id;
};
const remove = (id: string): void => {
  const index = members.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  members[index]!.registration.release();
  members.splice(index, 1);
  for (const item of hosts) item.scheduleRender();
};
for (const asset of parameters.getAll("asset")) add(asset);
const started = performance.now();
let firstDrawMs: number | null = null;
const snapshot = () => {
  const stats = members.map(
    ({ member }) => member.stats() as Record<string, any>,
  );
  const drawn = stats.reduce(
    (sum, value) =>
      sum +
      (value.renderer.drawnTiles ?? (value.renderer.drawnPoints > 0 ? 1 : 0)),
    0,
  );
  if (drawn > 0 && firstDrawMs === null)
    firstDrawMs = performance.now() - started;
  const settled =
    stats.length > 0 &&
    stats.every(
      (value) =>
        value.active === false ||
        ((value.kind === "pointCloud"
          ? !value.controller.workPending
          : value.sourceState === "ready" || value.sourceState === "failed") &&
          !value.queue?.workPending &&
          (value.renderer.pendingJobs ?? 0) === 0 &&
          (value.irreducibleBudget ||
            (value.renderer.drawnTiles ?? value.renderer.drawnPoints) > 0 ||
            value.resourceState?.status === "blocked" ||
            value.errorCount > 0)),
    );
  return {
    stats,
    members: members.map(({ id, asset, view }) => ({ id, asset, view })),
    memory: shared.stats(),
    settled,
    drawn,
    budget,
    firstDrawMs,
    elapsedMs: performance.now() - started,
    timings,
    errors,
    paints: host.paintCount(),
    renderer: host.view.device()?.adapterInfo.description ?? "WebGPU",
    deviceMemory: (navigator as Navigator & { deviceMemory?: number })
      .deviceMemory,
    heap: (performance as Performance & { memory?: object }).memory,
    coordinator: host.view.diagnostics(),
  };
};
Object.assign(window, {
  memoryMeasurement: {
    snapshot,
    resetDevice: () => host.view.requestDeviceReset(),
    add,
    remove,
    releaseDelayed() {
      for (const done of delayed.splice(0)) done();
    },
    setActive(id: string, active: boolean) {
      members.find((entry) => entry.id === id)?.registration.setActive(active);
    },
    configure(options: MemoryPoolOptions) {
      shared.configure(options);
      for (const item of hosts) item.scheduleRender();
    },
    pick(x: number, y: number, view = 0) {
      return members
        .filter((entry) => entry.view === view)
        .map((entry) => ({
          id: entry.id,
          result: entry.member.pick(hosts[view]!.camera(), x, y),
        }));
    },
    lookAt(distance: number) {
      for (const item of hosts) item.lookAt(distance);
    },
    render: host.scheduleRender,
  },
});
host.scheduleRender();

document
  .querySelector("#add")!
  .addEventListener("click", () =>
    add(document.querySelector<HTMLInputElement>("#asset")!.value),
  );
document.querySelector("#remove")!.addEventListener("click", () => {
  const last = members.at(-1);
  if (last) remove(last.id);
});
document.querySelector("#apply-budget")!.addEventListener("click", () => {
  shared.configure({
    totalBytes: Number(
      document.querySelector<HTMLInputElement>("#budget")!.value,
    ),
  });
  for (const item of hosts) item.scheduleRender();
});

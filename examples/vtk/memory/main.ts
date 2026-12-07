import {
  createMemoryPool,
  defaultMemoryBudgetBytes,
  type MemoryPoolOptions,
} from "../../../src/core";
import { IDENTITY } from "../../../src/core/mat4";
import type { StreamedWorkRegistration } from "../../../src/core/streamedSceneCoordinator";
import { addPagedPointCloud } from "../../../src/points/webgpu/pointScene";
import { addPagedTileset } from "../../../src/tiles3d/webgpu/tilesetPages";
import {
  createFrameLoop,
  createSceneHost,
  lookAt,
  type SceneCamera,
} from "../../../src/webgpu";
import { decodeAssets } from "tiled-vtkjs/assets";
import { DecodeWorkerPool } from "../../../src/tiles3d/decode";

const assets = decodeAssets({
  base: window.location.origin + "/",
  tilesetWorker: "tiles3d-decode-worker.js",
});
const parameters = new URLSearchParams(location.search);
const budget =
  Number(parameters.get("budget") ?? defaultMemoryBudgetBytes() / 1048576) *
  1048576;
const memory = createMemoryPool({ totalBytes: budget });
if (parameters.get("views") === "2")
  document.querySelector<HTMLElement>("#viewer")!.style.height = "45vh";
const viewer = document.querySelector<HTMLElement>("#viewer")!;
const errors: string[] = [];
const timings: { cpu: number[] } = { cpu: [] };
const workers = new DecodeWorkerPool({
  admission: memory.admission,
  workerUrl: assets.tilesetWorker,
});
const createView = (container: HTMLElement) => {
  let distance = 15;
  let camera: SceneCamera;
  let paints = 0;
  const scheduleRender = () => loop.invalidate();
  const view = createSceneHost({ container, memory, scheduleRender });
  const loop = createFrameLoop({
    host: view,
    beforeRender() {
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
    },
    afterRender(report) {
      paints = report.frame;
      timings.cpu.push(report.cpuSubmitMs);
      if (container === viewer) {
        const state = snapshot();
        document.querySelector("#status")!.textContent =
          `Drawn tiles: ${state.drawn}; budget: ${budget / 1048576} MiB; ${state.settled ? "settled" : "working"}`;
      }
    },
    onError(error) {
      document.querySelector("#status")!.textContent = String(error);
      errors.push(String(error));
    },
  });
  const dispose = () => {
    loop.dispose();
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
  member:
    | ReturnType<typeof addPagedPointCloud>
    | ReturnType<typeof addPagedTileset>;
  registration: StreamedWorkRegistration;
  view: number;
}[] = [];
const add = (asset: string, view = 0): string => {
  const ownerHost = hosts[view]!;
  const id = "asset-" + nextId++;
  const member =
    asset === "points" || asset === "delayed-points"
      ? addPagedPointCloud(ownerHost.view, {
          id,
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

          presentation: { mode: "fixed", diameterCssPx: 16 },
        })
      : addPagedTileset(
          ownerHost.view,
          {
            id,
            endpoint: new URL(`/memory-fixtures/${asset}`, location.href).href,
            revision: asset,
            tilesetToScene: IDENTITY,
            wasm: assets.wasm,
            onError: (error) => errors.push(String(error)),
          },
          workers,
        );
  members.push({ id, asset, member, registration: member, view });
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
  const stats = members.map(({ member }) => member.stats());
  const drawn = stats.reduce(
    (sum, value) => sum + value.renderer.drawnTileIds.length,
    0,
  );
  if (drawn > 0 && firstDrawMs === null)
    firstDrawMs = performance.now() - started;
  const settled =
    stats.length > 0 &&
    stats.every((value) =>
      value.kind === "points" ? value.loadPending === 0 : value.pending === 0,
    );
  return {
    stats,
    members: members.map(({ id, asset, view }) => ({ id, asset, view })),
    memory: {
      bytes: host.view.resources.cache.bytes,
      cap: host.view.resources.cache.maxBytes,
    },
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
      for (const item of hosts)
        if (options.totalBytes != null)
          item.view.resources.cache.setMaxBytes(options.totalBytes);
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
  const bytes = Number(
    document.querySelector<HTMLInputElement>("#budget")!.value,
  );
  for (const item of hosts) item.view.resources.cache.setMaxBytes(bytes);
  for (const item of hosts) item.scheduleRender();
});

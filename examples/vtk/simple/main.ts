import {
  copcPointCloud,
  createStreamingScene,
  sceneFrameAt,
} from "tiled-vtkjs/scene";
import { decodeAssets } from "tiled-vtkjs/assets";
import { createCopcWorkerTileSource } from "tiled-vtkjs/points";

const viewer = document.querySelector<HTMLElement>("#viewer")!;
const url = document.querySelector<HTMLInputElement>("#cloud-url")!;
const file = document.querySelector<HTMLInputElement>("#cloud-file")!;
const status = document.querySelector<HTMLOutputElement>("#status")!;

const assets = decodeAssets({ base: window.location.origin + "/" });
const reportError = (error: unknown) => {
  status.value = error instanceof Error ? error.message : String(error);
  status.classList.add("error");
};
const streamingView = createStreamingScene({
  container: viewer,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  assets,
  budgets: { points: 2_000_000 },
  onError: reportError,
});
streamingView.ready().catch(reportError);
let pending: AbortController | undefined;
let cloud: { release(): void } | undefined;
const load = async (input: string | File) => {
  pending?.abort();
  const operation = new AbortController();
  pending = operation;
  status.classList.remove("error");
  status.value = "Opening point cloud…";
  try {
    const source = await createCopcWorkerTileSource({
      source: input,
      signal: operation.signal,
      createWorker: () =>
        new Worker(new URL("../copc.worker.ts", import.meta.url), {
          type: "module",
        }),
      lazPerfWasmUrl: assets.lazPerfWasm,
    });
    if (operation.signal.aborted) {
      source.dispose?.();
      return;
    }
    cloud?.release();
    const mounted = streamingView.add(copcPointCloud({ source }));
    cloud = mounted;
    const bounds = source.metadata().bounds;
    if (bounds) {
      const center = bounds.min.map(
        (low, axis) => (low + bounds.max[axis]!) / 2,
      ) as [number, number, number];
      streamingView.navigation.fit(
        {
          center,
          radius: Math.max(
            1e-6,
            Math.hypot(
              ...bounds.max.map((high, axis) => high - bounds.min[axis]!),
            ) / 2,
          ),
        },
        false,
      );
    }
    const member = await mounted.ready;
    if (cloud !== mounted) return;
    const stop = streamingView.onFrame(() => {
      if (cloud !== mounted) {
        stop();
        return;
      }
      const count = member.stats().renderer.drawnPoints;
      if (count) {
        status.value = count.toLocaleString() + " points";
        stop();
      }
    });
    streamingView.invalidate();
  } catch (error) {
    if (!operation.signal.aborted) reportError(error);
  }
};

document.querySelector("#load-url")!.addEventListener("click", () => {
  if (url.value.trim()) void load(url.value.trim());
});
file.addEventListener("change", () => {
  const first = file.files?.[0];
  if (first) void load(first);
});
window.addEventListener(
  "pagehide",
  () => {
    pending?.abort();
    streamingView.dispose();
  },
  { once: true },
);
const initial = new URLSearchParams(location.search).get("cloud");
if (initial) {
  url.value = initial;
  void load(initial);
}

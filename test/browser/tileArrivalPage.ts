import { decodeAssets } from "../../src/assets/index";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
} from "../../src/scene/index";
import { lookAt } from "../../src/webgpu/index";

const frameCallbacks = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;
let requested: (() => void) | undefined;
window.requestAnimationFrame = (onComplete) => {
  frameCallbacks.set(nextFrameId, onComplete);
  requested?.();
  return nextFrameId++;
};
window.cancelAnimationFrame = (resource) => {
  frameCallbacks.delete(resource);
};

const pathSignal = () => {
  const signals = new Map<string, PromiseWithResolvers<void>>();
  return (path: string) => {
    const signal = signals.get(path) ?? Promise.withResolvers<void>();
    signals.set(path, signal);
    return signal;
  };
};
const fetchSignal = pathSignal();
const decodeSignal = pathSignal();
const startedFetches = new Set<string>();
const originalFetch = window.fetch;
window.fetch = (sourceData, init) => {
  const url =
    sourceData instanceof Request ? sourceData.url : String(sourceData);
  const filePath = new URL(url, location.href).pathname;
  startedFetches.add(filePath);
  fetchSignal(filePath).resolve();
  return originalFetch(sourceData, init);
};

const pathByJob = new Map<number, string>();
const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (
  this: Worker,
  detail: { kind?: string; jobId?: number; request?: { contentUrl: string } },
  ...remaining: unknown[]
) {
  if (detail?.kind === "decode" && detail.request && detail.jobId)
    pathByJob.set(detail.jobId, new URL(detail.request.contentUrl).pathname);
  return Reflect.apply(post, this, [detail, ...remaining]);
} as typeof post;
const messageDescriptor = Object.getOwnPropertyDescriptor(
  Worker.prototype,
  "onmessage",
)!;
Object.defineProperty(Worker.prototype, "onmessage", {
  configurable: true,
  get(this: Worker) {
    return messageDescriptor.get!.call(this);
  },
  set(this: Worker, handler: ((evt: MessageEvent) => void) | null) {
    messageDescriptor.set!.call(
      this,
      handler &&
        ((evt: MessageEvent<{ kind?: string; jobId?: number }>) => {
          handler.call(this, evt);
          const filePath =
            evt.data?.kind === "complete" && pathByJob.get(evt.data.jobId!);
          // Yield one task to drain decode callbacks.
          if (filePath) setTimeout(() => decodeSignal(filePath).resolve());
        }),
    );
  },
});

const query = new URL(location.href).searchParams;
const reportedErrors: string[] = [];
const viewer = createStreamingScene({
  container: document.querySelector<HTMLElement>("#view")!,
  frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
  background: [0, 0, 0],
  initialCamera: lookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [96, 96],
  }),
  assets: decodeAssets({ base: new URL("../dist/", location.href) }),
  onError: (cause) => reportedErrors.push(String(cause)),
});
await viewer.ready();
const identityKey = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const tileSet = viewer.add(
  tileset3d({
    url: new URL(query.get("tileset")!, location.href).href,
    tilesetToScene: identityKey,
    maximumScreenSpaceErrorPx: 1,
  }),
);

let observations: { uploadJobs: number }[] = [];
viewer.onFrame((_camera, summary) => observations.push(summary));
let timeMs = 0;

const advanceTime = async () => {
  const callbacks = [...frameCallbacks.values()];
  frameCallbacks.clear();
  const initial = observations.length;
  timeMs += 1000 / 60;
  for (const onComplete of callbacks) onComplete(timeMs);
  if (observations.length === initial) return false;
  await viewer.host.device()?.queue.onSubmittedWorkDone();
  return true;
};

const checkSceneErrors = () => {
  if (reportedErrors.length) throw new Error(reportedErrors.join("\n"));
};

const pixelData = async () => {
  const { data: testData } = await viewer.host.readColorPixels();
  const totals = { red: 0, green: 0, blue: 0 };
  for (let index = 0; index < testData.length; index += 4) {
    const [r, g, b] = [
      testData[index]!,
      testData[index + 1]!,
      testData[index + 2]!,
    ];
    if (r > 60 && r > g * 1.5 && r > b * 1.5) totals.red += 1;
    if (g > 60 && g > r * 1.5 && g > b * 1.5) totals.green += 1;
    if (b > 60 && b > r * 1.5 && b > g * 1.5) totals.blue += 1;
  }
  return { counts: totals, data: Array.from(testData) };
};

const api = {
  async settle() {
    observations = [];
    for (;;) {
      if (!frameCallbacks.size) {
        await new Promise((fulfill) => setTimeout(fulfill));
        if (!frameCallbacks.size) break;
      }
      await advanceTime();
    }
    checkSceneErrors();
    return {
      frames: observations.length,
      uploadJobs: observations.reduce(
        (total, { uploadJobs }) => total + uploadJobs,
        0,
      ),
    };
  },
  async runUntilRequested(filePath: string) {
    let finished = false;
    const fetched = fetchSignal(filePath).promise.then(() => {
      finished = true;
    });
    for (;;) {
      if (!frameCallbacks.size)
        await Promise.race([
          fetched,
          new Promise<void>((fulfill) => {
            requested = fulfill;
          }),
        ]);
      requested = undefined;
      if (finished) break;
      await advanceTime();
    }
    checkSceneErrors();
  },
  requested: (path: string) => startedFetches.has(path),
  async decoded(filePath: string) {
    await decodeSignal(filePath).promise;
    checkSceneErrors();
  },
  async frames(count: number) {
    const visible = [];
    observations = [];
    while (visible.length < count) {
      if (!frameCallbacks.size) {
        await new Promise((fulfill) => setTimeout(fulfill));
        if (!frameCallbacks.size) break;
      }
      if (!(await advanceTime())) continue;
      const { counts: totals, data: testData } = await pixelData();
      visible.push({
        counts: totals,
        data: testData,
        tiles: (await tileSet.ready).stats().renderer.drawnTileIds,
        uploadJobs: observations.at(-1)!.uploadJobs,
      });
    }
    checkSceneErrors();
    return visible;
  },
  pixels: pixelData,
};
Object.assign(window, { arrival: api });
document.querySelector("output")!.dataset.ready = "true";

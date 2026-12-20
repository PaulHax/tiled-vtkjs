import type { RequestJob } from "../../../../../../src/core/stream/requestQueue";
import { geodeticFromDegrees } from "../../../../../../src/core/ellipsoid";
import {
  ecefToScene,
  geodeticToScene,
  createSceneFrame,
  sceneToGeodetic,
} from "../../../../../../src/core/sceneFrame";
import { lookAt } from "../../../../../../src/core/sceneCamera";
import { createStreamingScene } from "../../../../../../src/scene/createStreamingScene";
import { DecodeWorkerPool } from "../../../../../../src/tiles3d/decode/pool";
import { splatTileHarmonicDegree } from "../../../../../../src/tiles3d/splatPageData";
import { createTilesetStream } from "../../../../../../src/tiles3d/selection/tilesetStream";
import {
  createSplatPageLayer,
  SPLAT_RENDERER_PAGE_BYTES,
  splatHarmonicsPageBytes,
  type SplatQuality,
} from "../../../../../../src/tiles3d/webgpu/splatPageLayer";

const frame = createSceneFrame(geodeticFromDegrees(18.31, 54.83, 0));
const ecefPlacement = [
  frame.east[0],
  frame.north[0],
  frame.up[0],
  0,
  frame.east[1],
  frame.north[1],
  frame.up[1],
  0,
  frame.east[2],
  frame.north[2],
  frame.up[2],
  0,
  ...ecefToScene(frame, [0, 0, 0]),
  1,
];
const params = new URL(location.href).searchParams;
declare const SPLAT_BENCH_QUALITY: SplatQuality | undefined;
const maximumSplats = Number(params.get("splats") ?? 2_000_000);
if (!Number.isSafeInteger(maximumSplats) || maximumSplats <= 0)
  throw new RangeError("The benchmark splat budget must be a positive integer");
const maximumSse = Number(params.get("sse") ?? 16);
const container = document.querySelector<HTMLElement>("#viewer")!;
const errors: string[] = [];

const viewer = createStreamingScene({
  container,
  frame,
  budgets: { splats: maximumSplats },
  onError: (error) => errors.push(String(error)),
});
await viewer.ready();
const { host, navigation } = viewer;
let lastFrame = 0;
viewer.onFrame((_camera, { frame }) => {
  lastFrame = frame;
  container.dataset.scenePending = "true";
  queueMicrotask(() =>
    requestAnimationFrame(() => {
      if (
        lastFrame === frame &&
        !viewer.stats().loop?.running &&
        !host.diagnostics().workPending
      )
        container.dataset.scenePending = "false";
    }),
  );
});
const workers = new DecodeWorkerPool({
  workerUrl: new URL("./tiles3dDecodeWorker.classic.js", location.href),
});

performance.setResourceTimingBufferSize(2048);
const epoch = () => performance.timeOrigin + performance.now();
const requests: {
  lane: RequestJob<unknown>["lane"];
  queued: number;
  attempts: { started: number; ended?: number; result?: string }[];
}[] = [];
const enqueue = host.resources.requests.enqueue;
host.resources.requests.enqueue = <T>(job: RequestJob<T>) => {
  const request: (typeof requests)[number] = {
    lane: job.lane,
    queued: epoch(),
    attempts: [],
  };
  requests.push(request);
  return enqueue({
    ...job,
    async run(signal) {
      const attempt: (typeof request.attempts)[number] = { started: epoch() };
      request.attempts.push(attempt);
      try {
        const result = await job.run(signal);
        attempt.result = "complete";
        return result;
      } catch (error) {
        attempt.result = signal.aborted ? "aborted" : "failed";
        throw error;
      } finally {
        attempt.ended = epoch();
      }
    },
  });
};
const decodedTiles: {
  id: string;
  path: string;
  networkStart?: number;
  responseEnd?: number;
  started: number;
  ended?: number;
  decodedFrame?: number;
}[] = [];
const decode = workers.decode.bind(workers);
workers.decode = (input, options) => {
  const ticket = decode(input, options);
  if (input.prepareSplatPages) {
    const row: (typeof decodedTiles)[number] = {
      id: input.prepareSplatPages.id,
      path: new URL(input.contentUrl).pathname,
      started: epoch(),
    };
    const timing = performance
      .getEntriesByName(input.contentUrl, "resource")
      .at(-1) as PerformanceResourceTiming | undefined;
    if (timing) {
      row.networkStart = performance.timeOrigin + timing.startTime;
      row.responseEnd = performance.timeOrigin + timing.responseEnd;
    }
    decodedTiles.push(row);
    void ticket.promise.then(
      () => {
        row.ended = epoch();
        row.decodedFrame = host.resources.frame;
      },
      () => {},
    );
  }
  return ticket;
};

const pageReadyFrames = new Map<string, number>();
const pagesReady: { id: string; frame: number; t: number }[] = [];
const staged: typeof pagesReady = [];
const desired: { frame: number; selected: string[]; engineCut: string[] }[] =
  [];
const phases: {
  readonly frame: number;
  readonly t: number;
  readonly prepareMs: number;
  readonly commitMs: number;
  readonly count: number;
  readonly targetCount: number;
  readonly published: readonly string[];
  readonly visible: readonly string[];
  readonly publishing: readonly { id: string; delay: number | null }[];
}[] = [];
const gpu: unknown[] = [];
host.onGpuFrameTimes((times) =>
  gpu.push({ t: performance.timeOrigin + performance.now(), ...times }),
);

const layer = createSplatPageLayer({
  renderer: host.renderer,
  device: host.webGpuDevice,
  resources: host.resources,
  maximumSplats,
  quality: SPLAT_BENCH_QUALITY,
  onStaged: (data) =>
    staged.push({ id: data.id, frame: host.resources.frame, t: epoch() }),
  onReady: (data) => {
    const frame = host.resources.frame;
    pageReadyFrames.set(data.id, frame);
    pagesReady.push({ id: data.id, frame, t: epoch() });
    member.changed();
  },
  onError: (error) => errors.push(String(error)),
});
const member = createTilesetStream({
  endpoint: new URL("/gaussian-city/tileset.json", location.href).href,
  revision: "city",
  tilesetToScene: ecefPlacement,
  workers,
  resources: host.resources,
  budget: { maxCount: maximumSplats },
  maximumErrorCssPx: maximumSse,
  isReady: ({ splat }) => !!splat && layer.ready(splat),
  rendererBytes: ({ splat }) =>
    splat
      ? splat.pages.length *
        (SPLAT_RENDERER_PAGE_BYTES +
          splatHarmonicsPageBytes(splatTileHarmonicDegree(splat)))
      : 0,
  retainContent: ({ splat }) => {
    if (splat) layer.retain(splat);
  },
  applyColors: layer.applyColors,
  onError: (error) => errors.push(String(error)),
});

const prepare = layer.prepare;
const commit = layer.commit;
let prepMs = 0;
let drawn = new Set<string>();
let count = 0;
layer.prepare = () => {
  const start = performance.now();
  prepare();
  prepMs = performance.now() - start;
};
layer.commit = (context) => {
  const start = performance.now();
  commit(context);
  const frame = host.resources.frame;
  const commitMs = performance.now() - start;
  const next = new Set<string>();
  count = 0;
  const publishing: { id: string; delay: number | null }[] = [];
  for (const tile of layer.visibleTiles()) {
    next.add(tile.id);
    count += tile.pages.reduce((sum, page) => sum + page.tuples.length / 16, 0);
    if (drawn.has(tile.id)) continue;
    const readyAt = pageReadyFrames.get(tile.id);
    publishing.push({
      id: tile.id,
      delay: readyAt === undefined ? null : frame - readyAt,
    });
  }
  drawn = next;
  phases.push({
    frame,
    t: performance.timeOrigin + start,
    prepareMs: prepMs,
    commitMs,
    count,
    targetCount: layer
      .drawnTiles()
      .reduce(
        (total, tile) =>
          total +
          tile.pages.reduce((sum, page) => sum + page.tuples.length / 16, 0),
        0,
      ),
    publishing,
    published: layer.drawnTiles().map(({ id }) => id),
    visible: [...next],
  });
};
host.addMember(member, layer, ({ wanted, displayed }) => {
  const cut: string[] = [];
  for (let i = 0; i < member.engine.used.size; i += 1) {
    const entry = member.engine.used.get(i);
    if (
      entry.inFrustum &&
      entry.leaf &&
      entry.node.hasContent &&
      member.engine.isUsed(entry.key)
    )
      cut.push(entry.key.slice(entry.key.indexOf("\x00") + 1));
  }
  desired.push({
    frame: host.resources.frame,
    selected: cut,
    engineCut: displayed.flatMap(({ splat }) => (splat ? [splat.id] : [])),
  });
  layer.setTiles(
    wanted.flatMap(({ splat }) => (splat ? [splat] : [])),
    displayed.flatMap(({ splat }) => (splat ? [splat] : [])),
  );
});

const dataset = {
  kind: "tiles",
  stats: () => ({
    maximumScreenSpaceErrorPx: maximumSse,
    effectiveScreenSpaceErrorPx: maximumSse,
    renderer: { drawnTiles: drawn.size },
  }),
};
Object.assign(globalThis, {
  __probe: {
    map: {
      host,
      bench: {
        frame,
        lookAt,
        geodeticFromDegrees,
        geodeticToScene,
        sceneToGeodetic,
        navigation,
      },
      diagnostics: () => ({ drawnPatches: 0 }),
      renderPending: () => Boolean(viewer.stats().loop?.running),
      scheduleRender: viewer.invalidate,
    },
    datasets: () => [dataset],
    loading: () => member.workInputs().work.operations,
    gaussian: { stats: () => ({ displayedSplats: count }) },
    splatMeasurement: () => ({
      phases,
      gpu,
      errors,
      requests,
      decodedTiles,
      staged,
      desired,
      pagesReady,
    }),
    renderer: host.renderer,
    sampleGpu: () =>
      new Promise<number[]>((resolve) => {
        const times: number[] = [];
        const off = host.onGpuFrameTimes(({ totalMs }) => {
          times.push(totalMs);
          if (times.length < 24) viewer.invalidate();
          else {
            off();
            resolve(times);
          }
        });
        viewer.invalidate();
      }),
  },
});
viewer.invalidate();

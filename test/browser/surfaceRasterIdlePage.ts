import {
  createSceneFrame,
  createFrameLoop,
  createSceneHost,
  geodeticFromDegrees,
  lookAt,
} from "../../src/webgpu";
import {
  patchDraw,
  tessellatePatch,
  tileContaining,
  type ImageryTile,
} from "../../src/surface";
import {
  createSurfaceLayer,
  type SurfaceEntry,
} from "../../src/surface/webgpu";

const viewport = [320, 240] as const;
const tileSize = 16;
const segments = 32;
const location = geodeticFromDegrees(5, 52, 0);
const frame = createSceneFrame(location);
const tile = (zoom: number) =>
  tileContaining(location.longitude, location.latitude, zoom);

const solid = (
  zoom: number,
  color: readonly [number, number, number],
): ImageryTile => {
  const pixels = new Uint8Array(tileSize * tileSize * 4);
  const rgba = [...color, 255];
  for (let index = 0; index < pixels.length; index += 4) {
    pixels.set(rgba, index);
  }
  return { tile: tile(zoom), size: tileSize, pixels };
};

const reportError = (error: unknown) => {
  document.body.dataset.error = String(error);
};

const run = async () => {
  const container = document.querySelector<HTMLElement>("#view")!;
  const status = document.querySelector<HTMLOutputElement>("#status")!;
  const presentations =
    document.querySelector<HTMLOutputElement>("#presentations")!;
  const load = document.querySelector<HTMLButtonElement>("button")!;
  let scheduleRender = () => {};
  const host = createSceneHost({
    container,
    background: [1, 0, 1],
    scheduleRender: () => scheduleRender(),
    onError: reportError,
  });
  host.setCamera(
    lookAt([0, -10_000, 900], [0, 0, 0], [0, 0, 1], {
      viewportCssPx: viewport,
      verticalFov: Math.PI / 3,
      devicePixelRatio: 1,
    }),
  );
  await host.ready();
  const device = host.device()!;
  const layer = createSurfaceLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    segments,
    capacity: 1,
    rasterLayers: [{ tileSize, capacity: 2 }],
  });
  host.addLayer(layer);
  const entry: SurfaceEntry = {
    ...patchDraw(tessellatePatch(frame, tile(5), { segments })),
    id: "ground",
    colorA: [0, 0, 0, 1],
    colorB: [0, 0, 0, 1],
    split: 1,
    checks: 0,
  };
  const fine = solid(5, [27, 90, 222]);

  let request: { id: number; callback: FrameRequestCallback } | undefined;
  let nextId = 0;
  let presented = 0;
  let presentedWithoutQueuedUploads = 0;
  const hasScheduledFrame = () => request !== undefined;
  const loop = createFrameLoop({
    host,
    requestFrame(callback) {
      const id = ++nextId;
      request = { id, callback };
      return id;
    },
    cancelFrame(id) {
      if (request?.id === id) request = undefined;
    },
    afterRender(report) {
      presented += 1;
      if (!report.uploadsPending) presentedWithoutQueuedUploads += 1;
    },
    onError: reportError,
  });
  scheduleRender = loop.invalidate;
  window.addEventListener(
    "pagehide",
    () => {
      loop.dispose();
      host.dispose();
    },
    { once: true },
  );

  // Give queued scene work one browser frame and let that frame's GPU work finish.
  const step = async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame((timestamp) => {
        const scheduled = request;
        request = undefined;
        scheduled?.callback(timestamp);
        resolve();
      });
    });
    await device.queue.onSubmittedWorkDone();
  };
  // A missed upload budget under load does not advance the convergence check.
  const drain = async (drawLimit = Infinity) => {
    const start = presentedWithoutQueuedUploads;
    while (
      hasScheduledFrame() &&
      presentedWithoutQueuedUploads - start < drawLimit
    ) {
      await step();
    }
  };

  const loadFallbacks = async () => {
    const coarse = solid(3, [205, 48, 19]);
    const intermediate = solid(4, [19, 181, 48]);
    layer.setEntries([entry], [[fine, coarse, intermediate]]);
    loop.invalidate();
    await drain(12);

    const settled = !hasScheduledFrame();
    const before = presented;
    for (let turn = 0; turn < 3; turn += 1) await step();

    status.value = settled && !hasScheduledFrame() ? "Idle" : "Still rendering";
    presentations.value = String(presented - before);
    document.body.dataset.fallbackCheck = "complete";
  };
  const overCapacity = new URLSearchParams(window.location.search).has(
    "overCapacity",
  );
  const submitOversizedCut = async () => {
    const color = [1, 0, 0, 1] as const;
    const replacement = { ...entry, colorA: color, colorB: color };
    layer.setEntries([
      { ...replacement, id: "first replacement" },
      { ...replacement, id: "second replacement" },
    ]);
    loop.invalidate();
    await drain();
    status.value = "Submitted oversized cut";
  };
  if (overCapacity) load.textContent = "Submit oversized cut";

  load.addEventListener(
    "click",
    () => {
      load.disabled = true;
      void (overCapacity ? submitOversizedCut() : loadFallbacks()).catch(
        reportError,
      );
    },
    { once: true },
  );

  if (overCapacity) {
    const color = [0.1, 0.3, 0.85, 1] as const;
    layer.setEntries([{ ...entry, colorA: color, colorB: color }]);
  } else layer.setEntries([entry], [[fine]]);
  loop.invalidate();
  await drain();
  status.value = overCapacity ? "Ground ready" : "Fine imagery ready";
  document.body.dataset.fineReady = "true";
  load.disabled = false;
};

void run().catch(reportError);

import {
  createSceneFrame,
  geodeticFromDegrees,
  lookAt,
} from "../../src/webgpu";
import { sceneToGeodetic } from "../../src/core/sceneFrame";
import {
  mercatorX,
  mercatorY,
  rampHeight,
  RAMP_ORIGIN,
  RAMP_BASE,
} from "./reliefRamp";
import { createTestSurface, countBackground } from "./surfaceFixturePage";

const query = new URLSearchParams(location.search);
const origin = createSceneFrame(
  geodeticFromDegrees(RAMP_ORIGIN.longitude, RAMP_ORIGIN.latitude, RAMP_BASE),
);
const globe = query.has("globe");
const oblique = query.has("oblique");
const wideView = oblique || query.has("block") || query.has("budget");
const viewport = wideView ? ([384, 256] as const) : ([192, 128] as const);
if (wideView) {
  const view = document.querySelector<HTMLElement>("#view")!;
  view.style.width = "384px";
  view.style.height = "256px";
}
// Instrument only the isolated capture page. Decode jobs can start and finish
// between two frames, so a sample of active queue slots alone misses them.
const observeWorkers = () => {
  const events: unknown[] = [];
  const watched = new WeakSet<Worker>();
  const send = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (
    this: Worker,
    message,
    options?: StructuredSerializeOptions | Transferable[],
  ) {
    if (!watched.has(this)) {
      watched.add(this);
      this.addEventListener("message", ({ data }) => {
        events.push({
          time: performance.now(),
          id: data.id,
          event: data.error ? "error" : "finished",
        });
      });
    }
    const { id, task } = message;
    if (!task) return Reflect.apply(send, this, [message, options]);
    events.push({
      time: performance.now(),
      id,
      event: "submitted",
      kind: task.kind,
      tile: task.tile,
    });
    Reflect.apply(send, this, [message, options]);
  };
  return events;
};
const run = async () => {
  const capture = query.has("capture");
  const workers = capture ? observeWorkers() : [];
  const { host, layer, member, scheduleCount } = createTestSurface(origin, {
    relief: true,
    imageryLimit: oblique ? 38 : query.has("budget") ? 64 : undefined,
    maxZoom: query.has("overview") ? 2 : 15,
  });
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = viewport;
  const ctx = canvas.getContext("2d")!;

  const frames: {
    name: string;
    time: number;
    stable: boolean;
    holes: number;
    levels: number[];
    errors: number[];
  }[] = [];
  const pose = (east: number, above: number, tilt = 1) =>
    lookAt([east, -above * tilt, above], [east, 0, 0], [0, 1, 0], {
      viewportCssPx: viewport,
      verticalFov: Math.PI / 3,
    });
  const visit = async (
    name: string,
    camera: ReturnType<typeof pose>,
    settle = true,
  ) => {
    host.setCamera(camera);
    for (;;) {
      await host.ready();
      const before = scheduleCount();
      const time = performance.now();
      const report = host.render({ timestamp: time, intervalMs: null });
      const queue = host.resources.requests.stats();
      const image = await host.readColorPixels();
      const { width, height, data } = image;
      const stable =
        !!report &&
        !report.uploadsPending &&
        !report.pipelinesPending &&
        !member.workInputs().work.operations &&
        before === scheduleCount();
      const levels: number[] = [];
      const errors: number[] = [];
      for (let y = 4; y < height; y += 8)
        for (let x = 4; x < width; x += 8) {
          const offset = 4 * (y * width + x);
          const red = data[offset]!;
          levels.push(
            red === 255 || red === 0 ? -1 : Math.round((red - 16) / 14),
          );
          if (stable) {
            const hit = layer.pick(x, y);
            if (hit) {
              const point = sceneToGeodetic(origin, hit.scenePoint);
              errors.push(
                point.height -
                  (globe
                    ? RAMP_BASE
                    : rampHeight(
                        mercatorX((point.longitude * 180) / Math.PI),
                        mercatorY((point.latitude * 180) / Math.PI),
                      )),
              );
            }
          }
        }
      const frame = {
        name,
        time,
        stable,
        holes: countBackground(data),
        levels,
        errors,
      };
      frames.push(frame);
      if (capture) {
        ctx.putImageData(image, 0, 0);
        await (
          window as unknown as {
            recordFrame: (record: unknown) => Promise<void>;
          }
        ).recordFrame({
          ...frame,
          camera,
          queue,
          workers: workers.splice(0),
          readback: performance.now(),
          report,
          png: canvas.toDataURL(),
        });
      }
      if (!settle || stable) break;
      await new Promise(requestAnimationFrame);
    }
  };
  try {
    if (query.has("regional")) {
      await visit("start", pose(0, 350, 0));
      await visit("wide", pose(0, 5600, 0), false);
    } else if (query.has("pullback")) {
      await visit("start", pose(0, 350, 0));
      await visit("out", pose(0, 450, 0));
      // Simulate a frame with no time left for queued uploads.
      const uploads = host.resources.uploads;
      const flush = uploads.flush;
      uploads.flush = () => flush(0);
      await visit("wide", pose(0, 1450, 0), false);
      uploads.flush = flush;
    } else if (globe) {
      const overhead = (t: number) => pose(0, 450 * (16_000_000 / 450) ** t, 0);
      await visit("start", overhead(0));
      for (let i = 1; i <= 12; i++)
        await visit("out-" + i, overhead(i / 12), i === 12);
      for (let i = 11; i >= 0; i--)
        await visit("in-" + i, overhead(i / 12), i === 0);
    } else if (oblique) {
      await visit("start", pose(0, 1500, Math.tan((77 * Math.PI) / 180)));
    } else {
      await visit("start", wideView ? pose(0, 4000, 0) : pose(0, 1000));
    }
    if (query.has("motion")) {
      for (let i = 1; i <= 8; i++)
        await visit("zoom-" + i, pose(0, 1000 * 0.25 ** (i / 8)), i === 8);
      for (let i = 1; i <= 8; i++)
        await visit("pan-" + i, pose(120 * i, 250), i === 8);
      await visit("wide", pose(0, 3000), false);
      await visit("reverse", pose(960, 250));
      await visit("return", pose(0, 1000));
    }
    return {
      frames,
      adapter: host.adapterInfo(),
      resources: capture
        ? performance
            .getEntriesByType("resource")
            .filter((r) => /\/(terrain|imagery)\//.test(r.name))
            .map((r) => ({
              tile: new URL(r.name).pathname,
              start: r.startTime,
              end: r.startTime + r.duration,
            }))
        : [],
    };
  } finally {
    host.dispose();
  }
};
export type NavigationRun = Awaited<ReturnType<typeof run>>;
run().then(
  (value) => {
    document.body.dataset.result = JSON.stringify(value);
  },
  (error) => {
    document.body.dataset.error = String(error);
  },
);

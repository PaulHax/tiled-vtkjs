import { createFrameLoop, createSceneHost, lookAt } from "../../src/webgpu";

const container = document.querySelector<HTMLElement>("#view")!;
const status = document.querySelector<HTMLOutputElement>("#status")!;
const release = document.querySelector<HTMLButtonElement>("#release")!;
const host = createSceneHost({ container, background: [0.8, 0.1, 0.2] });
host.setCamera(
  lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], { viewportCssPx: [96, 64] }),
);
await host.ready();
const device = host.device()!;
const gpuDone = device.queue.onSubmittedWorkDone.bind(device.queue);
const held = new Promise<void>((resolve) =>
  release.addEventListener("click", () => resolve(), { once: true }),
);
device.queue.onSubmittedWorkDone = async () => {
  await Promise.all([gpuDone(), held]);
};

let renders = 0;
let ticks = 0;
const loop = createFrameLoop({
  host,
  keepAlive: () => renders < 4,
  requestFrame(callback) {
    return requestAnimationFrame((timestamp) => {
      ticks += 1;
      callback(timestamp);
      if (ticks === 5 && renders === 3) {
        status.value = "3 draws in 5 ticks with GPU completion held";
        release.disabled = false;
      }
    });
  },
  afterRender() {
    renders += 1;
    if (renders === 4) status.value = "4 draws after GPU completion";
  },
  onError(error) {
    status.value = String(error);
  },
});
loop.invalidate();
window.addEventListener(
  "pagehide",
  () => {
    loop.dispose();
    host.dispose();
  },
  { once: true },
);

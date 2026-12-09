import { decodeAssets } from "tiled-vtkjs/assets";
import { lookAt } from "tiled-vtkjs/webgpu";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  xyzImagery,
} from "tiled-vtkjs/scene";

const mode = new URL(location.href).searchParams.get("mode");
const canvas = document.querySelector("canvas");
const status = document.querySelector("[data-frame]");
const notice = document.querySelector("[role=alert]");
const green = [32, 220, 96];
const red = "#ef2f32";
const blue = "#0d4de5";
const yellow = "#f2be29";
const centers = [-36, -18, 0, 18, 36];
const scene = await createStreamingScene({
  canvas,
  frame: sceneFrameAt({ lon: 5, lat: 45, height: 0 }),
  initialCamera: lookAt([0, 0, 80], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
  }),
  assets: decodeAssets({ base: new URL("/library/", location.href) }),
  onError(error) {
    notice.value = String(error);
  },
});
scene.add(
  globe({
    imagery: [
      xyzImagery({
        url: "/imagery/{z}/{x}/{y}.png",
        maxZoom: 0,
        tileSize: 1,
      }),
    ],
  }),
);

const sourceCanvas = (colors, width = 2, height = 2) => {
  const source = document.createElement("canvas");
  source.width = width;
  source.height = height;
  const context = source.getContext("2d");
  colors.forEach((color, index) => {
    context.fillStyle = color;
    context.fillRect(
      (index * width) / colors.length,
      0,
      width / colors.length,
      height,
    );
  });
  return source;
};
const matrixAt = (east, halfWidth = 7) => [
  1 / halfWidth,
  0,
  0,
  0,
  0,
  0.1,
  0,
  0,
  0,
  0,
  0,
  0,
  -east / halfWidth,
  0,
  0,
  1,
];
const closeEnough = (rgb, target) =>
  rgb.every((value, channel) => Math.abs(value - target[channel]) <= 2);
const pixel = (image, x, y) => {
  const at = (y * image.width + x) * 4;
  return Array.from(image.data.subarray(at, at + 3));
};
const publish = (stage, excludedDevice) =>
  new Promise((resolve, reject) => {
    let pending = false;
    let newerFrame = false;
    const read = () => {
      if (scene.host.device() === excludedDevice) return;
      if (pending) {
        newerFrame = true;
        return;
      }
      pending = true;
      newerFrame = false;
      void scene.host.readColorPixels().then(
        (image) => {
          pending = false;
          if (!closeEnough(pixel(image, 64, 102), green)) {
            if (newerFrame) read();
            return;
          }
          stop();
          status.value = JSON.stringify({
            slots: [14, 39, 64, 89, 114].map((x) => pixel(image, x, 64)),
            halves: [54, 74].map((x) => pixel(image, x, 64)),
          });
          status.dataset.stage = stage;
          resolve();
        },
        (error) => {
          stop();
          reject(error);
        },
      );
    };
    const stop = scene.onFrame(read);
    scene.invalidate();
  });
const control = (label, stage, update) => {
  const button = document.createElement("button");
  button.textContent = label;
  button.onclick = () => {
    notice.value = "";
    void (async () => {
      const excludedDevice = await update();
      await publish(stage, excludedDevice);
    })().catch((error) => {
      notice.value = String(error);
      status.dataset.stage = "failed";
    });
  };
  document.body.append(button);
};
const refuse = (update) => {
  try {
    update();
  } catch (error) {
    notice.value = String(error);
  }
};

if (mode === "pose") {
  const source = sourceCanvas([red]);
  let image;
  control("Project source", "initial", () => {
    image = scene.addProjectedImage({ source, worldToClip: matrixAt(-18) });
  });
  control("Move projection", "moved", () => {
    const paint = source.getContext("2d");
    paint.fillStyle = blue;
    paint.fillRect(0, 0, source.width, source.height);
    image.update({ worldToClip: matrixAt(18) });
  });
}

if (mode === "limit") {
  const colors = [red, blue, yellow, "#b13cc8", "#25c2cf"];
  const add = (slot) =>
    scene.addProjectedImage({
      source: sourceCanvas([colors[slot]]),
      worldToClip: matrixAt(centers[slot]),
      order: slot,
    });
  let initial;
  let fifth;
  control("Project four", "full", () => {
    initial = [0, 1, 2, 3].map(add);
  });
  control("Try fifth while full", "add-refused", () => {
    refuse(() => add(4));
  });
  control("Hide fourth and project fifth", "fifth-visible", () => {
    initial[3].setVisible(false);
    fifth = add(4);
  });
  control("Try showing hidden image", "show-refused", () => {
    refuse(() => initial[3].setVisible(true));
  });
  control("Release fifth and show fourth", "fourth-restored", () => {
    fifth.release();
    initial[3].setVisible(true);
  });
}

if (mode === "resize" || mode === "loss") {
  let image;
  const worldToClip = matrixAt(0, 15);
  control("Project original", "initial", () => {
    image = scene.addProjectedImage({
      source: sourceCanvas([red]),
      worldToClip,
    });
  });
  control("Replace with larger source", "resized", () => {
    const source = sourceCanvas([blue, yellow], 8, 4);
    if (mode === "resize") {
      image.update({ source, worldToClip });
      return;
    }
    const frame = new VideoFrame(source, { timestamp: 0 });
    try {
      image.update({ source: frame, worldToClip });
    } finally {
      frame.close();
    }
  });
  if (mode === "loss")
    control("Destroy device and recover", "recovered", async () => {
      const old = scene.host.device();
      if (!old) throw new Error("Expected the painted WebGPU device");
      old.destroy();
      const { reason } = await old.lost;
      status.dataset.lossReason = reason;
      scene.host.requestDeviceReset();
      return old;
    });
}

await publish("ready");

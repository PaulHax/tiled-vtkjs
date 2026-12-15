import { decodeAssets } from "tiled-vtkjs/assets";
import { lookAt } from "tiled-vtkjs/webgpu";
import {
  createStreamingScene,
  globe,
  sceneFrameAt,
  xyzImagery,
  type ProjectedImage,
  type StreamingScene,
} from "tiled-vtkjs/scene";

type PixelData = Awaited<ReturnType<StreamingScene["host"]["readColorPixels"]>>;

const query = new URL(location.href).searchParams;
const mode = query.get("mode");
const renderCanvas = document.querySelector("canvas")!;
const statusElement =
  document.querySelector<HTMLOutputElement>("[data-frame]")!;
const notification = document.querySelector<HTMLOutputElement>("[role=alert]")!;
const green = [32, 220, 96];
const red = "#ef2f32";
const blue = "#0d4de5";
const yellow = "#f2be29";
const centers = [-36, -18, 0, 18, 36];
const viewer = createStreamingScene({
  canvas: renderCanvas,
  frame: sceneFrameAt({ lon: 5, lat: 45, height: 0 }),
  initialCamera: lookAt([0, 0, 80], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [128, 128],
  }),
  assets: decodeAssets({ base: new URL("/library/", location.href) }),
  pipelineCompileMode: query.get("compile") === "async" ? "async" : "sync",
  onError(error) {
    notification.value = String(error);
  },
});
viewer.add(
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

const sourceCanvas = (palette: readonly string[], width = 2, height = 2) => {
  const source = document.createElement("canvas");
  source.width = width;
  source.height = height;
  const ctx = source.getContext("2d")!;
  palette.forEach((color, index) => {
    ctx.fillStyle = color;
    ctx.fillRect(
      (index * width) / palette.length,
      0,
      width / palette.length,
      height,
    );
  });
  return source;
};
const matrixAt = (eastward: number, halfStroke = 7) => [
  1 / halfStroke,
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
  -eastward / halfStroke,
  0,
  0,
  1,
];
const closeEnough = (
  channels: readonly number[],
  destination: readonly number[],
) =>
  channels.every(
    (sample, component) => Math.abs(sample - destination[component]!) <= 2,
  );
const pixel = (bitmap: PixelData, pixelX: number, pixelY: number) => {
  const pixelOffset = (pixelY * bitmap.width + pixelX) * 4;
  return Array.from(bitmap.data.subarray(pixelOffset, pixelOffset + 3));
};
const present = (stage: string, excludedDevice?: unknown) =>
  new Promise<void>((fulfill, fail) => {
    let pending = false;
    let newerFrame = false;
    const readValue = (
      _camera?: unknown,
      summary?: { pipelinesPending: boolean },
    ) => {
      if (viewer.host.device() === excludedDevice) return;
      if (summary?.pipelinesPending) return;
      if (pending) {
        newerFrame = true;
        return;
      }
      pending = true;
      newerFrame = false;
      void viewer.host.readColorPixels().then(
        (image) => {
          pending = false;
          if (!closeEnough(pixel(image, 64, 102), green)) {
            if (newerFrame) readValue();
            return;
          }
          stop();
          statusElement.value = JSON.stringify({
            slots: [14, 39, 64, 89, 114].map((x) => pixel(image, x, 64)),
            halves: [54, 74].map((x) => pixel(image, x, 64)),
          });
          statusElement.dataset.stage = stage;
          fulfill();
        },
        (error) => {
          stop();
          fail(error);
        },
      );
    };
    const stop = viewer.onFrame(readValue);
    viewer.invalidate();
  });
const control = (caption: string, stage: string, update: () => unknown) => {
  const button = document.createElement("button");
  button.textContent = caption;
  button.onclick = () => {
    notification.value = "";
    void (async () => {
      const excludedDevice = await update();
      await present(stage, excludedDevice);
    })().catch((error) => {
      notification.value = String(error);
      statusElement.dataset.stage = "failed";
    });
  };
  document.body.append(button);
};
const deny = (update: () => unknown) => {
  try {
    update();
  } catch (error) {
    notification.value = String(error);
  }
};

if (mode === "pose") {
  const source = sourceCanvas([red]);
  let bitmap: ProjectedImage | undefined;
  control("Project source", "initial", () => {
    bitmap = viewer.addProjectedImage({ source, worldToClip: matrixAt(-18) });
  });
  control("Move projection", "moved", () => {
    const paintSpec = source.getContext("2d")!;
    paintSpec.fillStyle = blue;
    paintSpec.fillRect(0, 0, source.width, source.height);
    bitmap!.update({ worldToClip: matrixAt(18) });
  });
}

if (mode === "limit") {
  const colors = [red, blue, yellow, "#b13cc8", "#25c2cf"];
  const add = (slotIndex: number) =>
    viewer.addProjectedImage({
      source: sourceCanvas([colors[slotIndex]!]),
      worldToClip: matrixAt(centers[slotIndex]!),
      order: slotIndex,
    });
  let initial: ProjectedImage[] = [];
  let fifthItem: ProjectedImage | undefined;
  control("Project four", "full", () => {
    initial = [0, 1, 2, 3].map(add);
  });
  control("Try fifth while full", "add-refused", () => {
    deny(() => add(4));
  });
  control("Hide fourth and project fifth", "fifth-visible", () => {
    initial[3]!.setVisible(false);
    fifthItem = add(4);
  });
  control("Try showing hidden image", "show-refused", () => {
    deny(() => initial[3]!.setVisible(true));
  });
  control("Release fifth and show fourth", "fourth-restored", () => {
    fifthItem!.release();
    initial[3]!.setVisible(true);
  });
}

if (mode === "resize" || mode === "loss") {
  let bitmap: ProjectedImage | undefined;
  const worldToClip = matrixAt(0, 15);
  control("Project original", "initial", () => {
    bitmap = viewer.addProjectedImage({
      source: sourceCanvas([red]),
      worldToClip,
    });
  });
  control("Replace with larger source", "resized", () => {
    const source = sourceCanvas([blue, yellow], 8, 4);
    if (mode === "resize") {
      bitmap!.update({ source, worldToClip });
      return;
    }
    const frame = new VideoFrame(source, { timestamp: 0 });
    try {
      bitmap!.update({ source: frame, worldToClip });
    } finally {
      frame.close();
    }
  });
  if (mode === "loss")
    control("Destroy device and recover", "recovered", async () => {
      const old = viewer.host.device();
      if (!old) throw new Error("Expected the painted WebGPU device");
      old.destroy();
      const { reason } = await old.lost;
      statusElement.dataset.lossReason = reason;
      viewer.host.requestDeviceReset();
      return old;
    });
}

await present("ready");

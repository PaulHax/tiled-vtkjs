/** Scripted camera paths at 60 frames per second. */

import { lookAt, type SceneCamera } from "../../src/core/sceneCamera";
import type { Vec3 } from "./tilesets";

export type CameraPath = {
  readonly name: string;
  readonly cameras: readonly SceneCamera[];
  /** First frame of motion; earlier frames hold the start pose to settle. */
  readonly motionStart: number;
  /** First frame after the camera stops for good. */
  readonly motionEnd: number;
  /** Frames in which the camera moves (between motionStart and motionEnd). */
  readonly moving: readonly boolean[];
};

const VIEWPORT: readonly [number, number] = [1280, 720];
const camera = (eye: Vec3, target: Vec3): SceneCamera =>
  lookAt(eye, target, [0, 0, 1], {
    viewportCssPx: VIEWPORT,
    verticalFov: Math.PI / 3,
    near: 0.5,
  });

const smooth = (t: number) => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];

type Segment = {
  readonly frames: number;
  /** Pose at normalized time t in [0, 1]. */
  readonly pose: (t: number) => readonly [Vec3, Vec3];
  readonly still?: boolean;
};

const assemble = (
  name: string,
  settleFrames: number,
  segments: readonly Segment[],
  tailFrames: number,
): CameraPath => {
  const cameras: SceneCamera[] = [];
  const moving: boolean[] = [];
  const first = segments[0]!.pose(0);
  for (let i = 0; i < settleFrames; i += 1) {
    cameras.push(camera(...first));
    moving.push(false);
  }
  const motionStart = cameras.length;
  let last = first;
  for (const segment of segments) {
    for (let i = 1; i <= segment.frames; i += 1) {
      last = segment.pose(i / segment.frames);
      cameras.push(camera(...last));
      moving.push(!segment.still);
    }
  }
  const motionEnd = cameras.length;
  for (let i = 0; i < tailFrames; i += 1) {
    cameras.push(camera(...last));
    moving.push(false);
  }
  return { name, cameras, motionStart, motionEnd, moving };
};

export type PathScale = {
  readonly focus: Vec3;
  /** Characteristic horizontal size of the dataset, in scene units. */
  readonly size: number;
  readonly settleFrames?: number;
  readonly tailFrames?: number;
};

/** Pan, orbit, zoom in, zoom out and back, fast fly-through. */
export const cameraPaths = (options: PathScale): CameraPath[] => {
  const { focus, size } = options;
  const settle = options.settleFrames ?? 600;
  const tail = options.tailFrames ?? 360;
  const k = size / 8192;
  const oblique: Vec3 = [0, -0.5, 0.866];
  const pan: CameraPath = assemble(
    "pan",
    settle,
    [
      {
        frames: 480,
        pose: (t) => {
          const x = lerp(-1200 * k, 1200 * k, smooth(t));
          const eye = add(focus, [x, -700 * k, 350 * k]);
          return [eye, add(eye, [0, 600 * k, -350 * k])];
        },
      },
    ],
    tail,
  );
  const orbit: CameraPath = assemble(
    "orbit",
    settle,
    [
      {
        frames: 720,
        pose: (t) => {
          const a = 2 * Math.PI * smooth(t) - Math.PI / 2;
          return [
            add(focus, [900 * k * Math.cos(a), 900 * k * Math.sin(a), 450 * k]),
            focus,
          ];
        },
      },
    ],
    tail,
  );
  const distance = (from: number, to: number, t: number) =>
    Math.exp(lerp(Math.log(from), Math.log(to), smooth(t)));
  const zoomPose =
    (from: number, to: number) =>
    (t: number): readonly [Vec3, Vec3] => [
      add(focus, scale(oblique, distance(from, to, t) * k)),
      focus,
    ];
  const zoomIn: CameraPath = assemble(
    "zoom-in",
    settle,
    [{ frames: 300, pose: zoomPose(7000, 150) }],
    tail,
  );
  const zoomOutBack: CameraPath = assemble(
    "zoom-out-back",
    settle,
    [
      { frames: 120, pose: zoomPose(200, 6000) },
      { frames: 60, pose: () => zoomPose(200, 6000)(1), still: true },
      { frames: 120, pose: zoomPose(6000, 200) },
    ],
    tail,
  );
  const fly: CameraPath = assemble(
    "fly-through",
    settle,
    [
      {
        frames: 420,
        pose: (t) => {
          const eye = add(focus, [lerp(-3500 * k, 3500 * k, t), 0, 120 * k]);
          return [eye, add(eye, [400 * k, 0, -145 * k])];
        },
      },
    ],
    tail,
  );
  return [pan, orbit, zoomIn, zoomOutBack, fly];
};

/**
 * A settled close view, then a short orbit of `degrees` over `frames` that
 * brings new ground into view.
 */
export const closeOrbitPath = (
  options: PathScale & { readonly degrees?: number; readonly frames?: number },
): CameraPath => {
  const { focus, size } = options;
  const k = size / 8192;
  const radius = 260 * k;
  const height = 140 * k;
  const sweep = ((options.degrees ?? 30) * Math.PI) / 180;
  return assemble(
    "close-orbit",
    options.settleFrames ?? 900,
    [
      {
        frames: options.frames ?? 60,
        pose: (t) => {
          const a = -Math.PI / 2 + sweep * smooth(t);
          return [
            add(focus, [radius * Math.cos(a), radius * Math.sin(a), height]),
            focus,
          ];
        },
      },
    ],
    options.tailFrames ?? 360,
  );
};

/** Quality trace: halved while moving and for 30 frames after each stop. */
export const qualityTrace = (path: CameraPath): number[] => {
  const trace: number[] = [];
  let lastMoving = -Infinity;
  for (let frame = 0; frame < path.cameras.length; frame += 1) {
    if (path.moving[frame]) lastMoving = frame;
    trace.push(frame - lastMoving <= 30 ? 0.5 : 1);
  }
  return trace;
};

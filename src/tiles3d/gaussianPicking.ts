import { scenePoint } from "../core/frames";
import type { Vec3 } from "../core/geometry";
import {
  cameraRight,
  containsScenePixel,
  rayThroughCssPixel,
  type SceneCamera,
} from "../core/sceneCamera";
import type { MemberPickResult } from "../core/streamedMember";
import type { GaussianAttributes, GaussianTupleRange } from "./gaussianPacking";

const dot = ([x, y, z]: Vec3, [a, b, c]: Vec3) => x * a + y * b + z * c;
const VISIBLE_ALPHA = 1 / 255;

export const pickGaussian = (
  camera: SceneCamera,
  cssX: number,
  cssY: number,
  attributes: Pick<
    GaussianAttributes,
    "positions" | "scales" | "rotations" | "colors"
  > & {
    origin: Vec3;
    packed?: boolean;
  },
  ranges: readonly GaussianTupleRange[],
  lowpass: readonly number[],
  boundScale: number,
): MemberPickResult | null => {
  if (!containsScenePixel(camera, cssX, cssY)) return null;
  const {
    viewport: [left, top, width, height],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  const { forward, up, eye, near } = camera;
  const right = cameraRight(camera);
  const ray = rayThroughCssPixel(camera, cssX, cssY);
  const alongRay = dot(forward, ray.direction);
  const origin: Vec3 = [
    attributes.origin[0] - eye[0],
    attributes.origin[1] - eye[1],
    attributes.origin[2] - eye[2],
  ];
  const blurX = (lowpass[0]! * width * width) / 4;
  const blurY = (lowpass[2]! * height * height) / 4;
  const blurXY = (-lowpass[1]! * width * height) / 4;
  const blur = Math.sqrt(Math.max(blurX, blurY, 0));
  const { positions, scales, rotations, colors } = attributes;
  let depth = Infinity;
  let distancePx = Infinity;
  for (const { offset, count } of ranges) {
    for (let i = offset; i < offset + count; i += 1) {
      const position = attributes.packed ? i * 16 : i * 3;
      const scaleOffset = attributes.packed ? position + 4 : position;
      const rotation = attributes.packed ? position + 8 : i * 4;
      const alpha = colors[(attributes.packed ? position : rotation) + 3]!;
      if (alpha < VISIBLE_ALPHA) continue;
      const point: Vec3 = [
        positions[position]! + origin[0],
        positions[position + 1]! + origin[1],
        positions[position + 2]! + origin[2],
      ];
      const z = dot(point, forward);
      if (!(z >= near && z < depth)) continue;
      const x = dot(point, right) / z;
      const y = dot(point, up) / z;
      const px = cx + fx * x;
      const py = cy - fy * y;
      const dx = cssX - left - px;
      const dy = cssY - top - py;

      // Calibrated perspective derivatives use the same offscreen clamp as
      // the WebGPU covariance projection.
      const safePx = Math.max(-0.15 * width, Math.min(1.15 * width, px));
      const safePy = Math.max(-0.15 * height, Math.min(1.15 * height, py));
      const slopeX = (safePx - cx) / fx;
      const slopeY = (cy - safePy) / fy;
      const scaleX = scales[scaleOffset]!;
      const scaleY = scales[scaleOffset + 1]!;
      const scaleZ = scales[scaleOffset + 2]!;
      const radius =
        ((Math.max(scaleX, scaleY, scaleZ) * Math.max(fx, fy)) / z) *
        (1 + Math.max(Math.abs(slopeX), Math.abs(slopeY)));
      const support = Math.SQRT2 * boundScale * (radius + blur);
      if (Math.abs(dx) > support || Math.abs(dy) > support) continue;

      const qw = rotations[rotation]!;
      const qx = rotations[rotation + 1]!;
      const qy = rotations[rotation + 2]!;
      const qz = rotations[rotation + 3]!;
      const qLength = Math.hypot(qw, qx, qy, qz);
      const w = qLength ? qw / qLength : 1;
      const a = qLength ? qx / qLength : 0;
      const b = qLength ? qy / qLength : 0;
      const c = qLength ? qz / qLength : 0;
      const axes: readonly Vec3[] = [
        [1 - 2 * (b * b + c * c), 2 * (a * b + w * c), 2 * (a * c - w * b)],
        [2 * (a * b - w * c), 1 - 2 * (a * a + c * c), 2 * (b * c + w * a)],
        [2 * (a * c + w * b), 2 * (b * c - w * a), 1 - 2 * (a * a + b * b)],
      ];
      let xx = blurX;
      let xy = blurXY;
      let yy = blurY;
      for (let j = 0; j < 3; j += 1) {
        const axis = axes[j]!;
        const scale = scales[i * 3 + j]!;
        const depthRate = dot(axis, forward);
        const u = ((scale * fx) / z) * (dot(axis, right) - slopeX * depthRate);
        const v = ((scale * fy) / z) * (slopeY * depthRate - dot(axis, up));
        xx += u * u;
        xy += u * v;
        yy += v * v;
      }
      const determinant = xx * yy - xy * xy;
      if (!(determinant > 0)) continue;
      const normalized =
        (yy * dx * dx - 2 * xy * dx * dy + xx * dy * dy) / determinant;
      if (!(alpha * Math.exp(-0.5 * normalized) >= VISIBLE_ALPHA)) continue;
      depth = z;
      distancePx = Math.hypot(dx, dy);
    }
  }
  if (!Number.isFinite(depth)) return { status: "miss" };
  const rayDepth = depth / alongRay;
  return {
    status: "hit",
    rayDepth,
    distancePx,
    scenePoint: scenePoint(
      eye[0] + ray.direction[0] * rayDepth,
      eye[1] + ray.direction[1] * rayDepth,
      eye[2] + ray.direction[2] * rayDepth,
    ),
  };
};

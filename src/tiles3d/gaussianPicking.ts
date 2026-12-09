import { scenePoint } from "../core/frames";
import type { Vec3 } from "../core/geometry";
import { multiply } from "../core/mat4";
import {
  containsScenePixel,
  projectionMatrix,
  rayThroughCssPixel,
  viewRotationMatrix,
  type SceneCamera,
} from "../core/sceneCamera";
import type { MemberPickResult } from "../core/streamedMember";
import { SPLAT_TUPLE_FLOATS } from "./splatPageData";

const dot = ([x, y, z]: Vec3, [a, b, c]: Vec3) => x * a + y * b + z * c;
const VISIBLE_ALPHA = 1 / 255;

export const pickGaussian = (
  camera: SceneCamera,
  cssX: number,
  cssY: number,
  page: { readonly origin: Vec3; readonly tuples: Float32Array },
  lowpass: readonly number[],
  boundScale: number,
): MemberPickResult | null => {
  if (!containsScenePixel(camera, cssX, cssY)) return null;
  const [left, top, width, height] = camera.projection.viewport;
  const { forward, eye } = camera;
  const viewProj = multiply(
    projectionMatrix(camera),
    viewRotationMatrix(camera),
  );
  const row = (axis: number): Vec3 => [
    viewProj[axis]!,
    viewProj[axis + 4]!,
    viewProj[axis + 8]!,
  ];
  const rowX = row(0);
  const rowY = row(1);
  const rowZ = row(2);
  const rowW = row(3);
  const normX = Math.hypot(...rowX);
  const normY = Math.hypot(...rowY);
  const normW = Math.hypot(...rowW);
  const ray = rayThroughCssPixel(camera, cssX, cssY);
  const alongRay = dot(forward, ray.direction);
  const origin: Vec3 = [
    page.origin[0] - eye[0],
    page.origin[1] - eye[1],
    page.origin[2] - eye[2],
  ];
  const blurX = (lowpass[0]! * width * width) / 4;
  const blurY = (lowpass[2]! * height * height) / 4;
  const blurXY = (-lowpass[1]! * width * height) / 4;
  const blur = Math.sqrt(Math.max(blurX, blurY, 0));
  const { tuples } = page;
  let depth = Infinity;
  let distancePx = Infinity;
  for (
    let position = 0;
    position < tuples.length;
    position += SPLAT_TUPLE_FLOATS
  ) {
    const scaleOffset = position + 4;
    const rotation = position + 8;
    const alpha = tuples[position + 3]!;
    if (alpha < VISIBLE_ALPHA) continue;
    const point: Vec3 = [
      tuples[position]! + origin[0],
      tuples[position + 1]! + origin[1],
      tuples[position + 2]! + origin[2],
    ];
    const z = dot(point, forward);
    if (!(z < depth)) continue;
    const clipW = dot(point, rowW) + viewProj[15]!;
    const clipZ = dot(point, rowZ) + viewProj[14]!;
    if (!(clipW > 0 && clipZ >= 0 && clipZ <= clipW)) continue;
    const x = (dot(point, rowX) + viewProj[12]!) / clipW;
    const y = (dot(point, rowY) + viewProj[13]!) / clipW;
    const dx = cssX - left - ((x + 1) * width) / 2;
    const dy = cssY - top - ((1 - y) * height) / 2;

    // Use the renderer's projective Jacobian and its offscreen guard.
    const safeX = Math.max(-1.3, Math.min(1.3, x));
    const safeY = Math.max(-1.3, Math.min(1.3, y));
    const pixelX = width / (2 * clipW);
    const pixelY = height / (2 * clipW);
    const scaleX = tuples[scaleOffset]!;
    const scaleY = tuples[scaleOffset + 1]!;
    const scaleZ = tuples[scaleOffset + 2]!;
    const radius =
      Math.max(scaleX, scaleY, scaleZ) *
      Math.max(
        pixelX * (normX + Math.abs(safeX) * normW),
        pixelY * (normY + Math.abs(safeY) * normW),
      );
    const support = Math.SQRT2 * boundScale * (radius + blur);
    if (Math.abs(dx) > support || Math.abs(dy) > support) continue;

    const qw = tuples[rotation]!;
    const qx = tuples[rotation + 1]!;
    const qy = tuples[rotation + 2]!;
    const qz = tuples[rotation + 3]!;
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
      const scale = tuples[scaleOffset + j]!;
      const depthRate = dot(axis, rowW);
      const u = scale * pixelX * (dot(axis, rowX) - safeX * depthRate);
      const v = scale * pixelY * (safeY * depthRate - dot(axis, rowY));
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
  if (!Number.isFinite(depth)) return { status: "miss" };
  const rayDepth = depth / alongRay;
  return {
    status: "hit",
    rayDepth,
    distancePx,
    scenePoint: scenePoint(
      ray.origin[0] + ray.direction[0] * rayDepth,
      ray.origin[1] + ray.direction[1] * rayDepth,
      ray.origin[2] + ray.direction[2] * rayDepth,
    ),
  };
};

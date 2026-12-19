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
import { dot } from "../core/vec3";
import { SPLAT_TUPLE_FLOATS } from "./splatPageData";
import { maximumSupport, supportedRadius } from "./splatSupport";

export const pickGaussian = (
  camera: SceneCamera,
  cssX: number,
  cssY: number,
  pages: readonly {
    readonly origin: Vec3;
    readonly tuples: Float32Array;
    readonly opacity: number;
  }[],
  lowpass: readonly number[],
  alphaCutoff: number,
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
  const blurX = (lowpass[0]! * width * width) / 4;
  const blurY = (lowpass[2]! * height * height) / 4;
  const blurXY = (-lowpass[1]! * width * height) / 4;
  const blur = Math.sqrt(Math.max(blurX, blurY, 0));

  let depth = Infinity;
  let distancePx = Infinity;
  // One projection and depth limit cover every visible page.
  for (const { origin, tuples, opacity } of pages) {
    if (!(opacity > 0)) continue;
    const cutoff = Math.fround(Math.fround(alphaCutoff) / opacity);
    // A cutoff at the peak collapses the projected quad to zero area.
    if (cutoff >= 1) continue;
    const ox = origin[0] - eye[0];
    const oy = origin[1] - eye[1];
    const oz = origin[2] - eye[2];
    for (
      let position = 0;
      position < tuples.length;
      position += SPLAT_TUPLE_FLOATS
    ) {
      const scaleOffset = position + 4;
      const rotationOffset = position + 8;
      const alpha = tuples[position + 3]!;
      if (alpha <= cutoff) continue;
      const px = tuples[position]! + ox;
      const py = tuples[position + 1]! + oy;
      const pz = tuples[position + 2]! + oz;
      const z = px * forward[0] + py * forward[1] + pz * forward[2];
      if (!(z < depth)) continue;
      const clipW = px * rowW[0] + py * rowW[1] + pz * rowW[2] + viewProj[15]!;
      const clipZ = px * rowZ[0] + py * rowZ[1] + pz * rowZ[2] + viewProj[14]!;
      if (!(clipW > 0 && clipZ >= 0 && clipZ <= clipW)) continue;
      const x =
        (px * rowX[0] + py * rowX[1] + pz * rowX[2] + viewProj[12]!) / clipW;
      const y =
        (px * rowY[0] + py * rowY[1] + pz * rowY[2] + viewProj[13]!) / clipW;
      const dx = cssX - left - ((x + 1) * width) / 2;
      const dy = cssY - top - ((1 - y) * height) / 2;

      // Match the renderer's projection derivative and guard band.
      const clampedX = Math.max(-1.3, Math.min(1.3, x));
      const clampedY = Math.max(-1.3, Math.min(1.3, y));
      const pixelX = width / (2 * clipW);
      const pixelY = height / (2 * clipW);
      const scaleX = tuples[scaleOffset]!;
      const scaleY = tuples[scaleOffset + 1]!;
      const scaleZ = tuples[scaleOffset + 2]!;
      const radius =
        Math.max(scaleX, scaleY, scaleZ) *
        Math.max(
          pixelX * (normX + Math.abs(clampedX) * normW),
          pixelY * (normY + Math.abs(clampedY) * normW),
        );
      const support = Math.SQRT2 * maximumSupport * (radius + blur);
      if (Math.abs(dx) > support || Math.abs(dy) > support) continue;

      const qw = tuples[rotationOffset]!;
      const qx = tuples[rotationOffset + 1]!;
      const qy = tuples[rotationOffset + 2]!;
      const qz = tuples[rotationOffset + 3]!;
      const quaternionLength = Math.hypot(qw, qx, qy, qz);
      const w = quaternionLength ? qw / quaternionLength : 1;
      const a = quaternionLength ? qx / quaternionLength : 0;
      const b = quaternionLength ? qy / quaternionLength : 0;
      const c = quaternionLength ? qz / quaternionLength : 0;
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
        const u = scale * pixelX * (dot(axis, rowX) - clampedX * depthRate);
        const v = scale * pixelY * (clampedY * depthRate - dot(axis, rowY));
        xx += u * u;
        xy += u * v;
        yy += v * v;
      }
      const determinant = xx * yy - xy * xy;
      if (!(determinant > 0)) continue;
      const distanceSquared =
        (yy * dx * dx - 2 * xy * dx * dy + xx * dy * dy) / determinant;
      const sigma = supportedRadius(alpha, cutoff);
      if (!(distanceSquared <= sigma * sigma)) continue;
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
      ray.origin[0] + ray.direction[0] * rayDepth,
      ray.origin[1] + ray.direction[1] * rayDepth,
      ray.origin[2] + ray.direction[2] * rayDepth,
    ),
  };
};

import { prepareView, type CameraView } from "./camera";
import type { Vec3 } from "./geometry";
import {
  cameraRight,
  cullingPlanes,
  projectedErrorCssPx,
  rayThroughCssPixel,
  type Plane,
  type SceneCamera,
} from "./sceneCamera";

export type SelectionCamera = CameraView | SceneCamera;

export const isSceneCamera = (camera: SelectionCamera): camera is SceneCamera =>
  "eye" in camera;

export const cameraEye = (camera: SelectionCamera): Vec3 =>
  isSceneCamera(camera) ? camera.eye : camera.position;

export type PreparedSelectionCamera = {
  readonly position: Vec3;
  readonly planes: readonly Plane[];
  readonly centerPlanes: readonly Plane[];
  screenSpaceError(length: number, distance: number): number;
  centerRayOffset(point: Vec3): number;
};

const dot = (a: Vec3, b: Vec3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const prepareSelectionCamera = (
  camera: SelectionCamera,
): PreparedSelectionCamera => {
  if (!isSceneCamera(camera)) {
    const { viewProj: matrix, position } = camera;
    const { planes, screenSpaceError, centerRayOffset } = prepareView(camera);
    return {
      position,
      planes,
      screenSpaceError,
      centerRayOffset,
      centerPlanes: [
        { normal: [matrix[0]!, matrix[4]!, matrix[8]!], d: matrix[12]! },
        { normal: [matrix[1]!, matrix[5]!, matrix[9]!], d: matrix[13]! },
      ],
    };
  }

  const {
    viewport: [left, top, width, height],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  const center = rayThroughCssPixel(camera, left + width / 2, top + height / 2);
  const right = cameraRight(camera);
  const centerPlane = (axis: Vec3, slope: number): Plane => {
    const normal = axis.map(
      (value, i) => value - slope * camera.forward[i]!,
    ) as unknown as Vec3;
    return { normal, d: -dot(normal, camera.eye) };
  };
  return {
    position: camera.eye,
    planes: cullingPlanes(camera),
    centerPlanes: [
      centerPlane(right, (width / 2 - cx) / fx),
      centerPlane(camera.up, (cy - height / 2) / fy),
    ],
    screenSpaceError: (length, distance) =>
      projectedErrorCssPx(camera, length, distance),
    centerRayOffset(point) {
      const x = point[0] - center.origin[0];
      const y = point[1] - center.origin[1];
      const z = point[2] - center.origin[2];
      const [dx, dy, dz] = center.direction;
      const cross = Math.hypot(
        y * dz - z * dy,
        z * dx - x * dz,
        x * dy - y * dx,
      );
      return Math.atan2(cross, x * dx + y * dy + z * dz);
    },
  };
};

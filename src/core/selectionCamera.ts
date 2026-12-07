import {
  copyCameraView,
  prepareView,
  sameCameraView,
  usableView,
  type CameraView,
} from "./camera";
import { finitePositive } from "./numeric";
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

export const usableSelectionCamera = (camera: SelectionCamera): boolean => {
  if (!isSceneCamera(camera)) return usableView(camera);
  const {
    fx,
    fy,
    cx,
    cy,
    viewport: [x, y, width, height],
  } = camera.projection;
  return (
    [fx, fy, width, height, camera.near].every(finitePositive) &&
    [x, y, cx, cy, ...camera.eye, ...camera.forward, ...camera.up].every(
      Number.isFinite,
    )
  );
};

export const copySelectionCamera = (
  camera: SelectionCamera,
): SelectionCamera =>
  !isSceneCamera(camera)
    ? copyCameraView(camera)
    : {
        ...camera,
        eye: [...camera.eye],
        forward: [...camera.forward],
        up: [...camera.up],
        viewportCssPx: [...camera.viewportCssPx],
        projection: {
          ...camera.projection,
          viewport: [...camera.projection.viewport],
        },
      };

const equalCoordinates = (a: readonly number[], b: readonly number[]) =>
  a.every((value, i) => value === b[i]);

export const sameSelectionCamera = (
  a: SelectionCamera,
  b: SelectionCamera,
): boolean => {
  if (!isSceneCamera(a)) return !isSceneCamera(b) && sameCameraView(a, b);
  if (!isSceneCamera(b)) return false;
  const ap = a.projection;
  const bp = b.projection;
  return (
    a.near === b.near &&
    a.far === b.far &&
    equalCoordinates(a.eye, b.eye) &&
    equalCoordinates(a.forward, b.forward) &&
    equalCoordinates(a.up, b.up) &&
    ap.fx === bp.fx &&
    ap.fy === bp.fy &&
    ap.cx === bp.cx &&
    ap.cy === bp.cy &&
    equalCoordinates(ap.viewport, bp.viewport)
  );
};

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
  const [dx, dy, dz] = center.direction;
  const [ox, oy, oz] = center.origin;
  const right = cameraRight(camera);
  const centerPlane = (axis: Vec3, slope: number): Plane => {
    if (camera.far !== undefined)
      return { normal: axis, d: -dot(axis, center.origin) };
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
      const x = point[0] - ox;
      const y = point[1] - oy;
      const z = point[2] - oz;
      const cross = Math.hypot(
        y * dz - z * dy,
        z * dx - x * dz,
        x * dy - y * dx,
      );
      return camera.far === undefined
        ? Math.atan2(cross, x * dx + y * dy + z * dz)
        : cross;
    },
  };
};

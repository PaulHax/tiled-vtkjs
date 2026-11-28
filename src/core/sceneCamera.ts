import type { Vec3 } from "./geometry";

/**
 * A perspective camera in the scene frame. The eye is kept in doubles and is
 * never sent to the GPU; drawables receive `origin - eye` offsets instead, and
 * the GPU applies only the rotation and an infinite-far, reversed-Z
 * projection.
 */
export type SceneCamera = {
  readonly eye: Vec3;
  /** Unit view direction. */
  readonly forward: Vec3;
  /** Unit, orthogonal to `forward`. */
  readonly up: Vec3;
  readonly verticalFov: number;
  readonly viewportCssPx: readonly [number, number];
  readonly devicePixelRatio: number;
  /** Near plane in meters. With reversed Z and no far plane it can stay tiny. */
  readonly near: number;
};

export const DEFAULT_NEAR = 0.001;

/** `n . p + d >= 0` inside. */
export type Plane = { readonly normal: Vec3; readonly d: number };

const dot = (a: Vec3, b: Vec3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const normalize = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(...a));

export type LookAtOptions = {
  readonly verticalFov?: number;
  readonly viewportCssPx: readonly [number, number];
  readonly devicePixelRatio?: number;
  readonly near?: number;
};

export const lookAt = (
  eye: Vec3,
  target: Vec3,
  upHint: Vec3,
  options: LookAtOptions,
): SceneCamera => {
  const forward = normalize(sub(target, eye));
  const right = cross(forward, upHint);
  if (Math.hypot(...right) < 1e-12) {
    throw new RangeError("up hint is parallel to the view direction");
  }
  return {
    eye,
    forward,
    up: normalize(cross(normalize(right), forward)),
    verticalFov: options.verticalFov ?? Math.PI / 3,
    viewportCssPx: options.viewportCssPx,
    devicePixelRatio: options.devicePixelRatio ?? 1,
    near: options.near ?? DEFAULT_NEAR,
  };
};

export const cameraRight = (camera: SceneCamera): Vec3 =>
  cross(camera.forward, camera.up);

const tangents = (camera: SceneCamera) => {
  const tanV = Math.tan(camera.verticalFov / 2);
  const [w, h] = camera.viewportCssPx;
  return { tanV, tanH: (tanV * w) / h };
};

/** Four side planes and the near plane. There is no far plane. */
export const cullingPlanes = (camera: SceneCamera): Plane[] => {
  const { tanV, tanH } = tangents(camera);
  const right = cameraRight(camera);
  const plane = (normal: Vec3): Plane => {
    const n = normalize(normal);
    return { normal: n, d: -dot(n, camera.eye) };
  };
  const nearPlane = {
    normal: camera.forward,
    d: -dot(camera.forward, camera.eye) - camera.near,
  };
  return [
    plane(add(right, scale(camera.forward, tanH))),
    plane(add(scale(right, -1), scale(camera.forward, tanH))),
    plane(add(camera.up, scale(camera.forward, tanV))),
    plane(add(scale(camera.up, -1), scale(camera.forward, tanV))),
    nearPlane,
  ];
};

export type Ray = { readonly origin: Vec3; readonly direction: Vec3 };

export const rayThroughCssPixel = (
  camera: SceneCamera,
  cssX: number,
  cssY: number,
): Ray => {
  const { tanV, tanH } = tangents(camera);
  const [w, h] = camera.viewportCssPx;
  const x = (2 * cssX) / w - 1;
  const y = 1 - (2 * cssY) / h;
  return {
    origin: camera.eye,
    direction: normalize(
      add(
        camera.forward,
        add(scale(cameraRight(camera), x * tanH), scale(camera.up, y * tanV)),
      ),
    ),
  };
};

/** CSS pixel position of a scene point, or null behind the eye. */
export const projectToCssPx = (
  camera: SceneCamera,
  p: Vec3,
): readonly [number, number] | null => {
  const v = sub(p, camera.eye);
  const depth = dot(v, camera.forward);
  if (!(depth > 0)) return null;
  const { tanV, tanH } = tangents(camera);
  const [w, h] = camera.viewportCssPx;
  const ndcX = dot(v, cameraRight(camera)) / (depth * tanH);
  const ndcY = dot(v, camera.up) / (depth * tanV);
  return [((ndcX + 1) / 2) * w, ((1 - ndcY) / 2) * h];
};

/** Screen-space size in CSS pixels of a world-space error at a distance. */
export const projectedErrorCssPx = (
  camera: SceneCamera,
  error: number,
  distance: number,
): number =>
  (error * camera.viewportCssPx[1]) /
  (2 * Math.tan(camera.verticalFov / 2) * Math.max(distance, camera.near));

/**
 * Column-major world-to-view rotation with no translation. Drawables add their
 * camera-relative offset before it is applied.
 */
export const viewRotationMatrix = (camera: SceneCamera): Float32Array => {
  const r = cameraRight(camera);
  const u = camera.up;
  const f = camera.forward;
  return Float32Array.of(
    r[0],
    u[0],
    -f[0],
    0,
    r[1],
    u[1],
    -f[1],
    0,
    r[2],
    u[2],
    -f[2],
    0,
    0,
    0,
    0,
    1,
  );
};

/** Column-major reversed-Z projection with an infinite far plane. */
export const projectionMatrix = (camera: SceneCamera): Float32Array => {
  const { tanV } = tangents(camera);
  const [w, h] = camera.viewportCssPx;
  const f = 1 / tanV;
  return Float32Array.of(
    f / (w / h),
    0,
    0,
    0,
    0,
    f,
    0,
    0,
    0,
    0,
    0,
    -1,
    0,
    0,
    camera.near,
    0,
  );
};

/** `origin - eye`, computed in doubles and rounded once to f32. */
export const cameraRelativeOffset = (
  origin: Vec3,
  eye: Vec3,
): readonly [number, number, number] => [
  Math.fround(origin[0] - eye[0]),
  Math.fround(origin[1] - eye[1]),
  Math.fround(origin[2] - eye[2]),
];

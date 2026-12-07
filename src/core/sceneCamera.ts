import type { Bounds, Vec3 } from "./geometry";
import { transformPoint, type Mat16 } from "./mat4";
import { finitePositive } from "./numeric";

/**
 * A camera in the scene frame. The eye is kept in doubles and is
 * never sent to the GPU; drawables receive `origin - eye` offsets instead, and
 * the GPU applies only the rotation and an infinite-far, reversed-Z
 * projection.
 */
export type SceneCamera = {
  readonly eye: Vec3;
  /** Distance along the view direction used for camera navigation and replay. */
  readonly focusDistance?: number;
  /** Unit view direction. */
  readonly forward: Vec3;
  /** Unit, orthogonal to `forward`. */
  readonly up: Vec3;
  /** Full canvas size, including any letterbox or pillarbox. */
  readonly viewportCssPx: readonly [number, number];
  readonly projection: CameraProjection;
  readonly devicePixelRatio: number;
  /** Near plane in meters. With reversed Z and no far plane it can stay tiny. */
  readonly near: number;
  readonly far?: number;
};

/** An image rect in canvas CSS pixels. Its origin is at the upper left. */
export type ImageViewport = readonly [
  x: number,
  y: number,
  width: number,
  height: number,
];

type Intrinsics = {
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
};

type CameraProjection = Intrinsics & {
  /** Focal lengths and principal point are in CSS pixels within this rect. */
  readonly viewport: ImageViewport;
};

export type CameraCalibration = Intrinsics & {
  /** Native image size for the supplied calibration, in image pixels. */
  readonly imageSizePx: readonly [number, number];
  readonly viewportCssPx: ImageViewport;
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
  readonly calibration?: CameraCalibration;
  readonly orthographic?: {
    readonly parallelScale: number;
    readonly far: number;
  };
};

const cameraProjection = (options: LookAtOptions): CameraProjection => {
  const [canvasWidth, canvasHeight] = options.viewportCssPx;
  const calibration = options.calibration;
  if (!calibration) {
    const focal =
      canvasHeight /
      (2 *
        (options.orthographic?.parallelScale ??
          Math.tan((options.verticalFov ?? Math.PI / 3) / 2)));
    return {
      viewport: [0, 0, canvasWidth, canvasHeight],
      fx: focal,
      fy: focal,
      cx: canvasWidth / 2,
      cy: canvasHeight / 2,
    };
  }
  const {
    viewportCssPx: viewport,
    imageSizePx: [imageWidth, imageHeight],
    fx,
    fy,
    cx,
    cy,
  } = calibration;
  const [x, y, width, height] = viewport;
  if (
    ![x, y, width, height, imageWidth, imageHeight, fx, fy, cx, cy].every(
      Number.isFinite,
    ) ||
    Math.min(width, height, imageWidth, imageHeight, fx, fy) <= 0 ||
    x < 0 ||
    y < 0 ||
    x + width > canvasWidth ||
    y + height > canvasHeight
  ) {
    throw new RangeError("invalid camera calibration or image viewport");
  }
  const sx = width / imageWidth;
  const sy = height / imageHeight;
  return { viewport, fx: fx * sx, fy: fy * sy, cx: cx * sx, cy: cy * sy };
};

export const lookAt = (
  eye: Vec3,
  target: Vec3,
  upHint: Vec3,
  options: LookAtOptions,
): SceneCamera => {
  const offset = sub(target, eye);
  const forward = normalize(offset);
  const right = cross(forward, upHint);
  if (Math.hypot(...right) < 1e-12) {
    throw new RangeError("up hint is parallel to the view direction");
  }
  return {
    eye,
    focusDistance: Math.hypot(...offset),
    forward,
    up: normalize(cross(normalize(right), forward)),
    viewportCssPx: options.viewportCssPx,
    projection: cameraProjection(options),
    devicePixelRatio: options.devicePixelRatio ?? 1,
    near: options.near ?? DEFAULT_NEAR,
    ...(options.orthographic ? { far: options.orthographic.far } : {}),
  };
};

export const usableSceneCamera = (camera: SceneCamera): boolean => {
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
    ) &&
    (camera.far === undefined ||
      (Number.isFinite(camera.far) && camera.far > camera.near))
  );
};

export const cameraRight = (camera: SceneCamera): Vec3 =>
  cross(camera.forward, camera.up);

/** Four side planes and the near plane. There is no far plane. */
export const cullingPlanes = (camera: SceneCamera): Plane[] => {
  const {
    viewport: [, , width, height],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  const right = cameraRight(camera);
  const plane = (normal: Vec3): Plane => {
    const n = normalize(normal);
    return { normal: n, d: -dot(n, camera.eye) };
  };
  const nearPlane = {
    normal: camera.forward,
    d: -dot(camera.forward, camera.eye) - camera.near,
  };
  if (camera.far !== undefined) {
    const side = (normal: Vec3, margin: number): Plane => ({
      normal,
      d: margin - dot(normal, camera.eye),
    });
    return [
      side(right, cx / fx),
      side(scale(right, -1), (width - cx) / fx),
      side(camera.up, (height - cy) / fy),
      side(scale(camera.up, -1), cy / fy),
      nearPlane,
      side(scale(camera.forward, -1), camera.far),
    ];
  }
  return [
    plane(add(right, scale(camera.forward, cx / fx))),
    plane(add(scale(right, -1), scale(camera.forward, (width - cx) / fx))),
    plane(add(camera.up, scale(camera.forward, (height - cy) / fy))),
    plane(add(scale(camera.up, -1), scale(camera.forward, cy / fy))),
    nearPlane,
  ];
};

export type Ray = { readonly origin: Vec3; readonly direction: Vec3 };

export const rayThroughCssPixel = (
  camera: SceneCamera,
  cssX: number,
  cssY: number,
): Ray => {
  const {
    viewport: [left, top],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  const x = (cssX - left - cx) / fx;
  const y = (top + cy - cssY) / fy;
  if (camera.far !== undefined)
    return {
      origin: add(
        camera.eye,
        add(scale(cameraRight(camera), x), scale(camera.up, y)),
      ),
      direction: camera.forward,
    };
  return {
    origin: camera.eye,
    direction: normalize(
      add(
        camera.forward,
        add(scale(cameraRight(camera), x), scale(camera.up, y)),
      ),
    ),
  };
};

export const containsScenePixel = (
  camera: SceneCamera,
  cssX: number,
  cssY: number,
) => {
  const [left, top, width, height] = camera.projection.viewport;
  return (
    cssX >= left && cssX < left + width && cssY >= top && cssY < top + height
  );
};

export const rayNearDepth = (camera: SceneCamera, ray: Ray) =>
  camera.near / dot(ray.direction, camera.forward);

/** CSS pixel position of a scene point, or null behind the eye. */
export const projectToCssPx = (
  camera: SceneCamera,
  p: Vec3,
): readonly [number, number] | null => {
  const v = sub(p, camera.eye);
  const depth = dot(v, camera.forward);
  if (!(depth > 0)) return null;
  const {
    viewport: [left, top],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  const perspectiveDepth = camera.far === undefined ? depth : 1;
  return [
    left + cx + (fx * dot(v, cameraRight(camera))) / perspectiveDepth,
    top + cy - (fy * dot(v, camera.up)) / perspectiveDepth,
  ];
};

/** Conservative screen bounds, or null when a corner is behind the eye. */
export const projectedBoundsCssPx = (
  camera: SceneCamera,
  bounds: Bounds,
  matrix?: Mat16,
): ImageViewport | null => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const x of [bounds.min[0], bounds.max[0]]) {
    for (const y of [bounds.min[1], bounds.max[1]]) {
      for (const z of [bounds.min[2], bounds.max[2]]) {
        const point: Vec3 = [x, y, z];
        const p = projectToCssPx(
          camera,
          matrix ? transformPoint(matrix, point) : point,
        );
        if (!p || !p.every(Number.isFinite)) return null;
        minX = Math.min(minX, p[0]);
        minY = Math.min(minY, p[1]);
        maxX = Math.max(maxX, p[0]);
        maxY = Math.max(maxY, p[1]);
      }
    }
  }
  return [minX, minY, maxX - minX, maxY - minY];
};

/** Screen-space size in CSS pixels of a world-space error at a distance. */
export const projectedErrorCssPx = (
  camera: SceneCamera,
  error: number,
  distance: number,
): number =>
  (error * Math.max(camera.projection.fx, camera.projection.fy)) /
  (camera.far === undefined ? Math.max(distance, camera.near) : 1);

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
  const {
    viewport: [, , width, height],
    fx,
    fy,
    cx,
    cy,
  } = camera.projection;
  if (camera.far !== undefined) {
    const depth = camera.far - camera.near;
    return Float32Array.of(
      (2 * fx) / width,
      0,
      0,
      0,
      0,
      (2 * fy) / height,
      0,
      0,
      0,
      0,
      1 / depth,
      0,
      (2 * cx) / width - 1,
      1 - (2 * cy) / height,
      camera.far / depth,
      1,
    );
  }
  return Float32Array.of(
    (2 * fx) / width,
    0,
    0,
    0,
    0,
    (2 * fy) / height,
    0,
    0,
    1 - (2 * cx) / width,
    (2 * cy) / height - 1,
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

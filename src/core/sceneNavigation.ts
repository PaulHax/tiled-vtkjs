import { enuBasis, type Geodetic, WGS84_A, WGS84_B } from "./ellipsoid";
import type { Vec3 } from "./geometry";
import { rayThroughCssPixel, type Ray, type SceneCamera } from "./sceneCamera";
import {
  ecefDirectionToScene,
  ecefToScene,
  geodeticToScene,
  sceneDirectionToEcef,
  sceneToEcef,
  sceneToGeodetic,
  sceneUp,
  type SceneFrame,
} from "./sceneFrame";

export type SceneNavigationOptions = {
  readonly frame: SceneFrame;
  readonly pick?: (
    camera: SceneCamera,
    cssX: number,
    cssY: number,
  ) => Vec3 | undefined;
  /** Minimum height above the ellipsoid or the supplied terrain sample. */
  readonly clearance?: number;
  readonly groundHeight?: (point: Vec3) => number | undefined;
  readonly maximumZoomDistance?: number;
};

type PointerGesture = (cssX: number, cssY: number) => SceneCamera;
type ZoomGesture = (logDistanceRatio: number) => SceneCamera;
export type SceneExtent = {
  readonly center: Vec3;
  readonly radius: number;
};

export type SceneNavigation = {
  fit(camera: SceneCamera, target: SceneExtent): SceneCamera;
  beginFlyTo(
    camera: SceneCamera,
    target: SceneExtent,
  ): (fraction: number) => SceneCamera;
  beginPan(camera: SceneCamera, cssX: number, cssY: number): PointerGesture;
  beginOrbit(camera: SceneCamera, cssX: number, cssY: number): PointerGesture;
  beginZoom(camera: SceneCamera, cssX: number, cssY: number): ZoomGesture;
};

const dot = (a: Vec3, b: Vec3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const length = (a: Vec3): number => Math.hypot(...a);
const unit = (a: Vec3): Vec3 => scale(a, 1 / length(a));
const clamp = (x: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, x));
const without = (a: Vec3, axis: Vec3): Vec3 =>
  sub(a, scale(axis, dot(a, axis)));

const rotate = (v: Vec3, axis: Vec3, angle: number): Vec3 => {
  const cosine = Math.cos(angle);
  return add(
    add(scale(v, cosine), scale(cross(axis, v), Math.sin(angle))),
    scale(axis, dot(axis, v) * (1 - cosine)),
  );
};

const angleBetween = (a: Vec3, b: Vec3): number =>
  Math.atan2(length(cross(a, b)), dot(a, b));

const nearestPositiveRoot = (
  a: number,
  halfB: number,
  c: number,
): number | undefined => {
  const d = halfB * halfB - a * c;
  if (d < 0) return undefined;
  const q = -halfB - (halfB < 0 ? -1 : 1) * Math.sqrt(d);
  if (q === 0) return undefined;
  const first = q / a;
  const other = c / q;
  if (first > 0 && other > 0) return Math.min(first, other);
  const far = Math.max(first, other);
  return far > 0 ? far : undefined;
};

const onRay = (ray: Ray, depth: number): Vec3 =>
  add(ray.origin, scale(ray.direction, depth));

const scaledEllipsoidRay = (frame: SceneFrame, ray: Ray) => {
  const scaled = ([x, y, z]: Vec3): Vec3 => [
    x / WGS84_A,
    y / WGS84_A,
    z / WGS84_B,
  ];
  const origin = scaled(sceneToEcef(frame, ray.origin));
  const direction = scaled(sceneDirectionToEcef(frame, ray.direction));
  return { origin, direction };
};

const ellipsoidDepth = (origin: Vec3, direction: Vec3) => {
  const radius = length(origin);
  return nearestPositiveRoot(
    dot(direction, direction),
    dot(origin, direction),
    (radius - 1) * (radius + 1),
  );
};

/** The first ray hit on WGS84, or the ellipsoid point nearest a ray that misses. */
export const ellipsoidPivot = (frame: SceneFrame, ray: Ray): Vec3 => {
  const { origin, direction } = scaledEllipsoidRay(frame, ray);
  const depth = ellipsoidDepth(origin, direction);
  if (depth !== undefined) return onRay(ray, depth);
  const nearest = unit(
    add(
      origin,
      scale(
        direction,
        Math.max(0, -dot(origin, direction) / dot(direction, direction)),
      ),
    ),
  );
  return ecefToScene(frame, [
    nearest[0] * WGS84_A,
    nearest[1] * WGS84_A,
    nearest[2] * WGS84_B,
  ]);
};

const panOnPlane =
  (camera: SceneCamera, pivot: Vec3, normal: Vec3): PointerGesture =>
  (x, y) => {
    const ray = rayThroughCssPixel(camera, x, y);
    const slope = dot(ray.direction, normal);
    if (Math.abs(slope) < 1e-6) return camera;
    const depth = dot(sub(pivot, ray.origin), normal) / slope;
    if (depth <= 0) return camera;
    return { ...camera, eye: add(camera.eye, sub(pivot, onRay(ray, depth))) };
  };

/** Limit the swing as the cursor approaches the tangent ray. */
const horizonDirection = (
  ray: Vec3,
  inward: Vec3,
  limit: number,
  start: number,
): Vec3 => {
  const angle = angleBetween(ray, inward);
  const cutoff = Math.max(start, 0.9 * limit);
  if (angle <= cutoff) return ray;
  const span = limit - cutoff;
  if (span <= 1e-10) return ray;
  const delta = angle - cutoff;
  const softened = cutoff + span * (delta / (span + delta));
  const side = without(ray, inward);
  if (length(side) < 1e-12) return inward;
  return add(
    scale(inward, Math.cos(softened)),
    scale(unit(side), Math.sin(softened)),
  );
};

const signedAngle = (angle: number): number =>
  Math.atan2(Math.sin(angle), Math.cos(angle));

/**
 * Form a level basis at the eye while keeping the grabbed point at its
 * original screen offset whenever the level frame allows it.
 */
const levelView = (
  baseline: Vec3,
  vertical: Vec3,
  ray: Vec3,
  across: number,
  elevation: number,
): { forward: Vec3; up: Vec3 } => {
  const projected = without(baseline, vertical);
  const rightBaseline = unit(
    length(projected) > 1e-8 ? projected : cross(ray, vertical),
  );
  const horizontal = cross(vertical, rightBaseline);
  const a = dot(ray, rightBaseline);
  const b = dot(ray, horizontal);
  let yaw = 0;
  // Damping preserves a continuous heading near nadir, where azimuth
  // cannot always preserve the horizontal offset of an off-center grab.
  for (let i = 0; i < 8; i += 1) {
    const value = a * Math.cos(yaw) + b * Math.sin(yaw);
    const slope = b * Math.cos(yaw) - a * Math.sin(yaw);
    yaw += clamp(
      ((across - value) * slope) / (slope * slope + 0.0001),
      -0.12,
      0.12,
    );
  }
  const right = rotate(rightBaseline, vertical, yaw);
  const heading = cross(vertical, right);
  const pitch = clamp(
    Math.atan2(dot(ray, vertical), dot(ray, heading)) - elevation,
    -Math.PI / 2,
    Math.PI / 2,
  );
  const forward = add(
    scale(heading, Math.cos(pitch)),
    scale(vertical, Math.sin(pitch)),
  );
  return { forward, up: cross(right, forward) };
};

const levelAboutRay = (forward: Vec3, up: Vec3, normal: Vec3, ray: Vec3) => {
  const right = cross(forward, up);
  return levelView(
    right,
    normal,
    ray,
    dot(ray, right),
    Math.atan2(dot(ray, up), dot(ray, forward)),
  );
};

const interpolateDirection = (
  from: Vec3,
  to: Vec3,
  fraction: number,
  across: Vec3,
) => {
  const axis = cross(from, to);
  const magnitude = length(axis);
  if (magnitude > 1e-10)
    return rotate(
      from,
      scale(axis, 1 / magnitude),
      angleBetween(from, to) * fraction,
    );
  return dot(from, to) > 0
    ? from
    : rotate(from, unit(without(across, from)), Math.PI * fraction);
};

const basisAt = (frame: SceneFrame, point: Geodetic) => {
  const { east, north, up } = enuBasis(point.longitude, point.latitude);
  return [
    ecefDirectionToScene(frame, east),
    ecefDirectionToScene(frame, north),
    ecefDirectionToScene(frame, up),
  ] as const;
};

export const createSceneNavigation = ({
  frame,
  pick,
  clearance = 0.01,
  groundHeight,
  maximumZoomDistance = 4 * WGS84_A,
}: SceneNavigationOptions): SceneNavigation => {
  const pivotAt = (camera: SceneCamera, x: number, y: number) =>
    pick?.(camera, x, y) ??
    ellipsoidPivot(frame, rayThroughCssPixel(camera, x, y));

  const minimumAltitude = (point: Vec3) =>
    (groundHeight?.(point) ?? 0) + clearance;
  const aboveGround = (point: Vec3) =>
    sceneToGeodetic(frame, point).height >= minimumAltitude(point);
  const clearedEye = (eye: Vec3): Vec3 => {
    const place = sceneToGeodetic(frame, eye);
    const height = minimumAltitude(eye);
    return place.height >= height
      ? eye
      : geodeticToScene(frame, { ...place, height });
  };

  const fitPosition = (camera: SceneCamera, target: SceneExtent): Geodetic => {
    if (!Number.isFinite(target.radius) || target.radius < 0) {
      throw new RangeError(
        "scene extent radius must be finite and non-negative",
      );
    }
    const {
      viewport: [, , width, height],
      fx,
      fy,
      cx,
      cy,
    } = camera.projection;
    const tangent = Math.max(
      0.01,
      Math.min(cx / fx, (width - cx) / fx, cy / fy, (height - cy) / fy),
    );
    const center = sceneToGeodetic(frame, target.center);
    const distance = (1.05 * target.radius) / Math.sin(Math.atan(tangent));
    return {
      ...center,
      height: Math.max(
        minimumAltitude(target.center),
        center.height + Math.max(clearance, distance),
      ),
    };
  };

  const fitted = (camera: SceneCamera, place: Geodetic): SceneCamera => {
    const [, north, up] = basisAt(frame, place);
    return {
      ...camera,
      eye: geodeticToScene(frame, place),
      forward: scale(up, -1),
      up: north,
    };
  };

  return {
    fit(camera, target) {
      return fitted(camera, fitPosition(camera, target));
    },
    beginFlyTo(camera, target) {
      const from = sceneToGeodetic(frame, camera.eye);
      const to = fitPosition(camera, target);
      const startBasis = basisAt(frame, from);
      const longitudeDelta = signedAngle(to.longitude - from.longitude);
      const altitudeOffset = 1 - Math.min(0, from.height, to.height);
      const startHeight = Math.log(from.height + altitudeOffset);
      const endHeight = Math.log(to.height + altitudeOffset);
      return (fraction) => {
        if (!Number.isFinite(fraction) || fraction <= 0) return camera;
        if (fraction >= 1) return fitted(camera, to);
        const t = fraction * fraction * (3 - 2 * fraction);
        const place = {
          longitude: from.longitude + longitudeDelta * t,
          latitude: from.latitude + (to.latitude - from.latitude) * t,
          height:
            Math.exp(startHeight + (endHeight - startHeight) * t) -
            altitudeOffset,
        };
        const middleBasis = basisAt(frame, place);
        const carry = (v: Vec3): Vec3 =>
          add(
            add(
              scale(middleBasis[0], dot(startBasis[0], v)),
              scale(middleBasis[1], dot(startBasis[1], v)),
            ),
            scale(middleBasis[2], dot(startBasis[2], v)),
          );
        const startForward = carry(camera.forward);
        const startUp = carry(camera.up);
        const forward = interpolateDirection(
          startForward,
          scale(middleBasis[2], -1),
          t,
          startUp,
        );
        const north = middleBasis[1];
        const interpolatedUp = interpolateDirection(
          startUp,
          north,
          t,
          middleBasis[2],
        );
        const projectedUp = without(interpolatedUp, forward);
        const projectedNorth = without(north, forward);
        const up = unit(
          length(projectedUp) > 1e-8
            ? projectedUp
            : length(projectedNorth) > 1e-8
              ? projectedNorth
              : without(middleBasis[0], forward),
        );
        return {
          ...camera,
          eye: clearedEye(geodeticToScene(frame, place)),
          forward,
          up,
        };
      };
    },
    beginPan(camera, x, y) {
      const pivot = pivotAt(camera, x, y);
      const normal = sceneUp(frame, pivot);
      const initial = rayThroughCssPixel(camera, x, y);
      const eye = sceneToEcef(frame, camera.eye);
      const target = sceneToEcef(frame, pivot);
      const radius = length(target);
      const eyeRadius = length(eye);
      const planeGesture = panOnPlane(camera, pivot, normal);
      const inPlane = (nextX: number, nextY: number) => {
        const next = planeGesture(nextX, nextY);
        if (next === camera) return camera;
        const eye = clearedEye(next.eye);
        return {
          ...next,
          eye,
          ...levelAboutRay(
            next.forward,
            next.up,
            sceneUp(frame, eye),
            unit(sub(pivot, eye)),
          ),
        };
      };
      if (
        eyeRadius <= radius ||
        Math.abs(dot(initial.direction, normal)) < 0.05
      )
        return inPlane;
      const inward = scale(eye, -1 / eyeRadius);
      const horizon = Math.asin(radius / eyeRadius);
      const startAngle = angleBetween(
        sceneDirectionToEcef(frame, initial.direction),
        inward,
      );
      return (nextX, nextY) => {
        if (nextX === x && nextY === y) return camera;
        const localRay = rayThroughCssPixel(camera, nextX, nextY);
        const direction = horizonDirection(
          sceneDirectionToEcef(frame, localRay.direction),
          inward,
          horizon,
          startAngle,
        );
        const depth = nearestPositiveRoot(
          1,
          dot(eye, direction),
          (eyeRadius - radius) * (eyeRadius + radius),
        );
        if (depth === undefined) return inPlane(nextX, nextY);
        const point = unit(add(eye, scale(direction, depth)));
        const destination = scale(target, 1 / radius);
        const axis = cross(point, destination);
        const sine = length(axis);
        if (sine < 1e-15) return camera;
        const swing = (v: Vec3) =>
          rotate(
            v,
            scale(axis, 1 / sine),
            Math.atan2(sine, dot(point, destination)),
          );
        const nextEye = clearedEye(ecefToScene(frame, swing(eye)));
        const forward = ecefDirectionToScene(
          frame,
          swing(sceneDirectionToEcef(frame, camera.forward)),
        );
        const up = ecefDirectionToScene(
          frame,
          swing(sceneDirectionToEcef(frame, camera.up)),
        );
        const leveled = levelAboutRay(
          forward,
          up,
          sceneUp(frame, nextEye),
          unit(sub(pivot, nextEye)),
        );
        return { ...camera, eye: nextEye, ...leveled };
      };
    },
    beginZoom(camera, x, y) {
      const pivot = pivotAt(camera, x, y);
      const offset = sub(camera.eye, pivot);
      const distance = length(offset);
      if (!(distance > 0)) return () => camera;
      const axis = scale(offset, 1 / distance);
      const approach = Math.max(0.001, dot(axis, sceneUp(frame, pivot)));
      const minimumDistance = Math.min(distance, clearance / approach);
      const at = (d: number) => add(pivot, scale(axis, d));
      const pose = (eye: Vec3): SceneCamera => ({
        ...camera,
        eye,
        ...levelAboutRay(
          camera.forward,
          camera.up,
          sceneUp(frame, eye),
          scale(axis, -1),
        ),
      });
      return (logDistanceRatio) => {
        if (!Number.isFinite(logDistanceRatio) || logDistanceRatio === 0)
          return camera;
        const intended = clamp(
          distance * Math.exp(logDistanceRatio),
          minimumDistance,
          maximumZoomDistance,
        );
        if (aboveGround(at(intended))) return pose(at(intended));
        if (intended >= distance || !aboveGround(camera.eye)) return camera;
        let low = intended;
        let high = distance;
        for (let i = 0; i < 48; i += 1) {
          const candidate = (low + high) / 2;
          if (aboveGround(at(candidate))) high = candidate;
          else low = candidate;
        }
        return pose(at(high));
      };
    },
    beginOrbit(camera, x, y) {
      const pointerRay = rayThroughCssPixel(camera, x, y);
      const { origin, direction } = scaledEllipsoidRay(frame, pointerRay);
      const depth = ellipsoidDepth(origin, direction);
      const pivot =
        pick?.(camera, x, y) ??
        (depth === undefined ? undefined : onRay(pointerRay, depth));
      if (!pivot) return () => camera;
      const normal = sceneUp(frame, pivot);
      const offset = sub(camera.eye, pivot);
      if (!(length(offset) > 0)) return () => camera;
      const cameraRight = cross(camera.forward, camera.up);
      const tangentRight = without(cameraRight, normal);
      const orbitRight = unit(
        length(tangentRight) > 1e-8
          ? tangentRight
          : cross(camera.forward, normal),
      );
      const pointerRight = dot(pointerRay.direction, cameraRight);
      const pointerPitch = Math.atan2(
        dot(pointerRay.direction, camera.up),
        dot(pointerRay.direction, camera.forward),
      );
      const pitch = Math.asin(clamp(dot(camera.forward, normal), -1, 1));
      return (nextX, nextY) => {
        if (nextX === x && nextY === y) return camera;
        const azimuth =
          ((x - nextX) / camera.projection.viewport[2]) * 2 * Math.PI;
        const tilt = clamp(
          ((y - nextY) / camera.projection.viewport[3]) * Math.PI,
          -Math.PI / 2 - pitch,
          Math.PI / 8 - pitch,
        );
        const eye = clearedEye(
          add(pivot, rotate(rotate(offset, orbitRight, tilt), normal, azimuth)),
        );
        return {
          ...camera,
          eye,
          ...levelView(
            rotate(orbitRight, normal, azimuth),
            sceneUp(frame, eye),
            unit(sub(pivot, eye)),
            pointerRight,
            pointerPitch,
          ),
        };
      };
    },
  };
};

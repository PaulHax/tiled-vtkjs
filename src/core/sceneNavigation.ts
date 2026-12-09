import { enuBasis, type Geodetic, WGS84_A, WGS84_B } from "./ellipsoid";
import type { Vec3 } from "./geometry";
import {
  containsScenePixel,
  rayThroughCssPixel,
  type Ray,
  type SceneCamera,
} from "./sceneCamera";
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
  /** Resolve ground at an eye position, optionally using a picked gesture pivot. */
  readonly groundHeight?: (point: Vec3, pivot?: Vec3) => number | undefined;
  readonly maximumZoomDistance?: number;
};

type PointerGesture = (cssX: number, cssY: number) => SceneCamera;
export type ZoomFocusRange = readonly [minimum: number, maximum: number];
type ZoomGesture = ((logDistanceRatio: number) => SceneCamera) & {
  readonly limitRatio?: (logDistanceRatio: number) => number;
};
export type SceneExtent = {
  readonly center: Vec3;
  readonly radius: number;
};

export type SceneNavigation = {
  /** Tilt is measured from nadir toward north, in radians. */
  fit(camera: SceneCamera, target: SceneExtent, tilt?: number): SceneCamera;
  beginFlyTo(
    camera: SceneCamera,
    target: SceneExtent,
  ): (fraction: number) => SceneCamera;
  beginPan(camera: SceneCamera, cssX: number, cssY: number): PointerGesture;
  beginOrbit(camera: SceneCamera, cssX: number, cssY: number): PointerGesture;
  beginZoom(
    camera: SceneCamera,
    cssX: number,
    cssY: number,
    focusRange?: ZoomFocusRange,
  ): ZoomGesture;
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

const navigationRay = (camera: SceneCamera, x: number, y: number) =>
  camera.projection.imageViewport && !containsScenePixel(camera, x, y)
    ? undefined
    : rayThroughCssPixel(camera, x, y);

const panOnPlane = (
  camera: SceneCamera,
  pivot: Vec3,
  normal: Vec3,
  startX: number,
  startY: number,
): PointerGesture => {
  const planeDepth = dot(sub(pivot, camera.eye), normal);
  const intersection = (x: number, y: number) => {
    const ray = navigationRay(camera, x, y);
    if (!ray) return;
    const slope = dot(ray.direction, normal);
    if (Math.abs(slope) < 1e-6) return undefined;
    const depth = planeDepth / slope;
    return depth > 0 ? onRay(ray, depth) : undefined;
  };
  const start = intersection(startX, startY);
  return (x, y) => {
    const end = intersection(x, y);
    return start && end
      ? { ...camera, eye: add(camera.eye, sub(start, end)) }
      : camera;
  };
};

/** Limit the swing as the cursor approaches the tangent ray. */
const horizonDirection = (ray: Vec3, inward: Vec3, limit: number): Vec3 => {
  const angle = angleBetween(ray, inward);
  const cutoff = 0.85 * limit;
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

const viewTangent = ({ projection }: SceneCamera) => {
  const {
    viewport: [, , width, height],
    fx,
    fy,
    cx,
    cy,
  } = projection;
  return Math.max(
    0.01,
    Math.min(cx / fx, (width - cx) / fx, cy / fy, (height - cy) / fy),
  );
};

export const createSceneNavigation = ({
  frame,
  pick,
  clearance = 0.01,
  groundHeight,
  maximumZoomDistance = 4 * WGS84_A,
}: SceneNavigationOptions): SceneNavigation => {
  const pivotAt = (camera: SceneCamera, x: number, y: number) => {
    const ray = navigationRay(camera, x, y);
    if (!ray) return;
    const picked = pick?.(camera, x, y);
    return { pivot: picked ?? ellipsoidPivot(frame, ray), picked, ray };
  };

  const minimumAltitude = (point: Vec3, pivot?: Vec3) =>
    (groundHeight?.(point, pivot) ?? 0) + clearance;
  const aboveGround = (point: Vec3, picked?: Vec3) =>
    sceneToGeodetic(frame, point).height >= minimumAltitude(point, picked);
  const clearedEye = (eye: Vec3, pivot?: Vec3): Vec3 => {
    const place = sceneToGeodetic(frame, eye);
    const height = minimumAltitude(eye, pivot);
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
    const center = sceneToGeodetic(frame, target.center);
    const distance =
      (1.05 * target.radius) / Math.sin(Math.atan(viewTangent(camera)));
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
    fit(camera, target, tilt = 0) {
      const place = fitPosition(camera, target);
      const overhead = fitted(camera, place);
      const focusDistance = length(sub(overhead.eye, target.center));
      if (tilt === 0) return { ...overhead, focusDistance };
      if (!Number.isFinite(tilt) || tilt < 0 || tilt >= Math.PI / 2)
        throw new RangeError("fit tilt must be between nadir and the horizon");
      const distance = focusDistance;
      const forward = add(
        scale(overhead.forward, Math.cos(tilt)),
        scale(overhead.up, Math.sin(tilt)),
      );
      const eye = clearedEye(sub(target.center, scale(forward, distance)));
      const direction = unit(sub(target.center, eye));
      const right = cross(overhead.forward, overhead.up);
      return {
        ...camera,
        eye,
        forward: direction,
        focusDistance: length(sub(target.center, eye)),
        up: unit(cross(right, direction)),
      };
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
        if (fraction >= 1) {
          const final = fitted(camera, to);
          return {
            ...final,
            focusDistance: length(sub(final.eye, target.center)),
          };
        }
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
      const target = pivotAt(camera, x, y);
      if (!target) return () => camera;
      const { pivot, picked, ray: initial } = target;
      const normal = sceneUp(frame, pivot);
      const eye = sceneToEcef(frame, camera.eye);
      const radius = length(sceneToEcef(frame, pivot));
      const eyeRadius = length(eye);
      const planeGesture = panOnPlane(camera, pivot, normal, x, y);
      const inPlane = (nextX: number, nextY: number) => {
        if (nextX === x && nextY === y) return camera;
        const next = planeGesture(nextX, nextY);
        return next === camera
          ? camera
          : { ...next, eye: clearedEye(next.eye, picked) };
      };
      if (eyeRadius <= radius) return inPlane;
      const inward = scale(eye, -1 / eyeRadius);
      const horizon = Math.asin(radius / eyeRadius);
      const spherePoint = (ray: Ray) => {
        const direction = horizonDirection(
          sceneDirectionToEcef(frame, ray.direction),
          inward,
          horizon,
        );
        const depth = nearestPositiveRoot(
          1,
          dot(eye, direction),
          (eyeRadius - radius) * (eyeRadius + radius),
        );
        return depth === undefined
          ? undefined
          : unit(add(eye, scale(direction, depth)));
      };
      const destination = spherePoint(initial);
      if (!destination) return inPlane;
      return (nextX, nextY) => {
        if (nextX === x && nextY === y) return camera;
        const ray = navigationRay(camera, nextX, nextY);
        const point = ray && spherePoint(ray);
        if (!point) return camera;
        const axis = cross(point, destination);
        const sine = length(axis);
        if (sine < 1e-15) return camera;
        const swing = (v: Vec3) =>
          rotate(
            v,
            scale(axis, 1 / sine),
            Math.atan2(sine, dot(point, destination)),
          );
        const nextEye = clearedEye(ecefToScene(frame, swing(eye)), picked);
        const forward = ecefDirectionToScene(
          frame,
          swing(sceneDirectionToEcef(frame, camera.forward)),
        );
        const up = ecefDirectionToScene(
          frame,
          swing(sceneDirectionToEcef(frame, camera.up)),
        );
        return { ...camera, eye: nextEye, forward, up };
      };
    },
    beginZoom(camera, x, y, focusRange) {
      const target = pivotAt(camera, x, y);
      if (!target) return () => camera;
      const { pivot, picked } = target;
      const offset = sub(camera.eye, pivot);
      const distance = length(offset);
      if (!(distance > 0)) return () => camera;
      const axis = scale(offset, 1 / distance);
      const approach = Math.max(0.001, dot(axis, sceneUp(frame, pivot)));
      const groundDistance = Math.min(distance, clearance / approach);
      // The wheel's anchor can be off center. Convert camera depth to
      // distance along that ray before applying the fitted zoom range.
      const depthPerDistance = -dot(axis, camera.forward);
      const limits =
        focusRange && depthPerDistance > 0 ? focusRange : undefined;
      const maximumDistance = limits
        ? Math.min(maximumZoomDistance, limits[1] / depthPerDistance)
        : maximumZoomDistance;
      const minimumDistance = limits
        ? Math.min(
            maximumDistance,
            Math.max(groundDistance, limits[0] / depthPerDistance),
          )
        : groundDistance;
      const at = (d: number) => add(pivot, scale(axis, d));
      // Dolly along the frozen grab ray. Re-levelling at each eye
      // position twists the image around an off-centre ray at globe scale.
      const pose = (eye: Vec3): SceneCamera => ({
        ...camera,
        eye,
        focusDistance: Math.max(
          camera.near,
          dot(sub(pivot, eye), camera.forward),
        ),
      });
      const move = (logDistanceRatio: number) => {
        if (!Number.isFinite(logDistanceRatio) || logDistanceRatio === 0)
          return camera;
        const intended = clamp(
          distance * Math.exp(logDistanceRatio),
          minimumDistance,
          maximumDistance,
        );
        if (aboveGround(at(intended), picked)) return pose(at(intended));
        if (intended >= distance || !aboveGround(camera.eye, picked))
          return camera;
        let low = intended;
        let high = distance;
        for (let i = 0; i < 48; i += 1) {
          const candidate = (low + high) / 2;
          if (aboveGround(at(candidate), picked)) high = candidate;
          else low = candidate;
        }
        return pose(at(high));
      };
      if (!limits) return move;
      const lower = Math.log(minimumDistance / distance);
      const upper = Math.log(maximumDistance / distance);
      return Object.assign(move, {
        limitRatio: (ratio: number) => clamp(ratio, lower, upper),
      });
    },
    beginOrbit(camera, x, y) {
      // At planetary scale a ground-centred tilt sweeps the eye through
      // the globe. Rotate the whole pose about the Earth instead.
      const center = ecefToScene(frame, [0, 0, 0]);
      const planetOffset = sub(camera.eye, center);
      if (length(planetOffset) * viewTangent(camera) >= WGS84_A) {
        const offset = planetOffset;
        const axis = unit(offset);
        const right = cross(camera.forward, camera.up);
        const tangent = without(right, axis);
        const pitchAxis = unit(
          length(tangent) > 1e-8 ? tangent : cross(camera.up, axis),
        );
        const yawAxis = cross(axis, pitchAxis);
        return (nextX, nextY) => {
          if (nextX === x && nextY === y) return camera;
          const azimuth =
            ((x - nextX) / camera.projection.viewport[2]) * 2 * Math.PI;
          const tilt = ((y - nextY) / camera.projection.viewport[3]) * Math.PI;
          const orbit = (direction: Vec3) =>
            rotate(rotate(direction, pitchAxis, tilt), yawAxis, azimuth);
          return {
            ...camera,
            eye: add(center, orbit(offset)),
            forward: orbit(camera.forward),
            up: orbit(camera.up),
          };
        };
      }
      const pointerRay = navigationRay(camera, x, y);
      if (!pointerRay) return () => camera;
      const { origin, direction } = scaledEllipsoidRay(frame, pointerRay);
      const depth = ellipsoidDepth(origin, direction);
      const picked = pick?.(camera, x, y);
      const pivot =
        picked ?? (depth === undefined ? undefined : onRay(pointerRay, depth));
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
        const orbitEye = (angle: number) =>
          add(
            pivot,
            rotate(rotate(offset, orbitRight, angle), normal, azimuth),
          );
        let eye = orbitEye(tilt);
        if (!aboveGround(eye, picked)) {
          let low = 0;
          let high = 1;
          for (let i = 0; i < 32; i += 1) {
            const fraction = (low + high) / 2;
            if (aboveGround(orbitEye(fraction * tilt), picked)) low = fraction;
            else high = fraction;
          }
          eye = clearedEye(orbitEye(low * tilt), picked);
        }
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

/** Camera gestures for datasets whose coordinates have no Earth placement. */
export const createLocalSceneNavigation = (): Omit<
  SceneNavigation,
  "beginFlyTo"
> => {
  const worldUp: Vec3 = [0, 0, 1];
  const focus = (camera: SceneCamera) =>
    camera.focusDistance ??
    Math.max(camera.near * 2, -dot(camera.eye, camera.forward));

  return {
    fit(camera, extent) {
      const distance = Math.max(
        camera.near * 2,
        (1.05 * extent.radius) / Math.sin(Math.atan(viewTangent(camera))),
      );
      const forward = unit([-0.6, -0.7, -0.45]);
      const up = unit(without(worldUp, forward));
      return {
        ...camera,
        eye: sub(extent.center, scale(forward, distance)),
        focusDistance: distance,
        forward,
        up,
      };
    },
    beginPan(camera, x, y) {
      const distance = focus(camera);
      const point = (sx: number, sy: number) => {
        const ray = navigationRay(camera, sx, sy);
        return ray && onRay(ray, distance / dot(ray.direction, camera.forward));
      };
      const anchor = point(x, y);
      return (sx, sy) => {
        const end = point(sx, sy);
        return anchor && end
          ? { ...camera, eye: add(camera.eye, sub(anchor, end)) }
          : camera;
      };
    },
    beginOrbit(camera, x, y) {
      const target = add(camera.eye, scale(camera.forward, focus(camera)));
      const offset = sub(camera.eye, target);
      const distance = length(offset);
      const azimuth = Math.atan2(offset[1], offset[0]);
      const pitch = Math.asin(clamp(offset[2] / distance, -1, 1));
      return (sx, sy) => {
        const yaw =
          azimuth - (2 * Math.PI * (sx - x)) / camera.viewportCssPx[0];
        const tilt = clamp(
          pitch + (Math.PI * (sy - y)) / camera.viewportCssPx[1],
          -Math.PI * 0.49,
          Math.PI * 0.49,
        );
        const radial: Vec3 = [
          Math.cos(yaw) * Math.cos(tilt),
          Math.sin(yaw) * Math.cos(tilt),
          Math.sin(tilt),
        ];
        const forward = scale(radial, -1);
        return {
          ...camera,
          eye: add(target, scale(radial, distance)),
          forward,
          up: unit(without(worldUp, forward)),
        };
      };
    },
    beginZoom(camera, x, y) {
      const ray = navigationRay(camera, x, y);
      if (!ray) return () => camera;
      const depth = Math.max(camera.near * 2, focus(camera));
      return (ratio) => {
        const next = clamp(depth * Math.exp(ratio), camera.near * 2, 1e10);
        const eye = onRay(
          ray,
          (depth - next) / dot(ray.direction, camera.forward),
        );
        return { ...camera, eye, focusDistance: next };
      };
    },
  };
};

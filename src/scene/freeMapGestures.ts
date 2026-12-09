import type { SceneCamera } from "../core/sceneCamera";
import type { SceneNavigation } from "../core/sceneNavigation";

export type ScreenPoint = readonly [number, number];
type Navigation = Pick<
  SceneNavigation,
  "beginPan" | "beginZoom" | "beginOrbit"
>;
type CameraStep = (fraction: number) => SceneCamera;
type Contacts = readonly [ScreenPoint, ScreenPoint];

export const viewCenter = ({ projection }: SceneCamera): ScreenPoint => {
  const [x, y, width, height] = projection.viewport;
  return [x + width / 2, y + height / 2];
};

export const interactiveTarget = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest(
    "button, input, select, textarea, a[href], [contenteditable], [role=button], [role=slider]",
  ) !== null;

export const orbitDegrees = (
  navigation: Navigation,
  camera: SceneCamera,
  pivot: ScreenPoint,
) => {
  const [, , width, height] = camera.projection.viewport;
  const orbit = navigation.beginOrbit(camera, ...pivot);
  return (bearing: number, pitch: number) =>
    orbit(
      pivot[0] + (bearing * width) / 360,
      pivot[1] - (pitch * height) / 180,
    );
};

const keyboardDirections = new Map<string, ScreenPoint>([
  ["ArrowLeft", [-1, 0]],
  ["ArrowRight", [1, 0]],
  ["ArrowUp", [0, -1]],
  ["ArrowDown", [0, 1]],
]);

export const keyCameraStep = (
  navigation: Navigation,
  camera: SceneCamera,
  event: KeyboardEvent,
): CameraStep | undefined => {
  if (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    interactiveTarget(event.target)
  )
    return;
  const center = viewCenter(camera);
  const zoom =
    event.key === "+" || event.key === "=" ? 1 : event.key === "-" ? -1 : 0;
  if (zoom) {
    const move = navigation.beginZoom(camera, ...center);
    const amount = -zoom * (event.shiftKey ? 2 : 1) * Math.LN2;
    return (fraction) => move(fraction * amount);
  }

  const direction = keyboardDirections.get(event.key);
  if (!direction) return;
  const [x, y] = direction;
  if (event.shiftKey) {
    const rotate = orbitDegrees(navigation, camera, center);
    return (fraction) => rotate(15 * x * fraction, -10 * y * fraction);
  }
  const pan = navigation.beginPan(camera, ...center);
  return (fraction) =>
    pan(center[0] - 100 * x * fraction, center[1] - 100 * y * fraction);
};

const midpoint = ([a, b]: Contacts): ScreenPoint => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
];
const delta = (a: ScreenPoint, b: ScreenPoint): ScreenPoint => [
  a[0] - b[0],
  a[1] - b[1],
];
const vector = ([a, b]: Contacts) => delta(b, a);
const angle = ([x, y]: ScreenPoint) => Math.atan2(y, x);
const vertical = ([x, y]: ScreenPoint) => Math.abs(y) > Math.abs(x);

export const beginTwoContact = (
  navigation: Navigation,
  camera: SceneCamera,
  start: Contacts,
) => {
  const startCenter = midpoint(start);
  const startVector = vector(start);
  const startDistance = Math.hypot(...startVector);
  const centerOrbit = orbitDegrees(navigation, camera, viewCenter(camera));
  const pan = navigation.beginPan(camera, ...startCenter);
  let mode: "pitch" | "pinch" | undefined;
  let shortestDiameter = startDistance;
  let zoomActive = false;
  let rotateActive = false;
  return (points: Contacts) => {
    const first = delta(points[0], start[0]);
    const second = delta(points[1], start[1]);
    if (!mode) {
      // The browser may deliver one contact's move ahead of the other.
      if (Math.min(Math.hypot(...first), Math.hypot(...second)) < 3)
        return camera;
      mode =
        !vertical(startVector) &&
        vertical(first) &&
        vertical(second) &&
        first[1] * second[1] > 0
          ? "pitch"
          : "pinch";
    }
    if (mode === "pitch") return centerOrbit(0, -(first[1] + second[1]) / 4);
    const center = midpoint(points);
    const currentVector = vector(points);
    const diameter = Math.hypot(...currentVector);
    const next = pan(...center);
    if (diameter < 1 || startDistance < 1) return next;
    shortestDiameter = Math.min(shortestDiameter, diameter);
    const ratio = Math.log(startDistance / diameter);
    const angleFromStart = angle(currentVector) - angle(startVector);
    const turn = Math.atan2(Math.sin(angleFromStart), Math.cos(angleFromStart));
    zoomActive ||= Math.abs(ratio) >= 0.1 * Math.LN2;
    rotateActive ||= (Math.abs(turn) * shortestDiameter) / 2 >= 25;
    const zoomed = zoomActive
      ? navigation.beginZoom(next, ...center)(ratio)
      : next;
    return rotateActive
      ? orbitDegrees(navigation, zoomed, center)((-turn * 180) / Math.PI, 0)
      : zoomed;
  };
};

export const beginBoxZoom = (
  navigation: Navigation,
  camera: SceneCamera,
  from: ScreenPoint,
  element: HTMLElement,
) => {
  const box = element.ownerDocument.createElement("div");
  box.setAttribute("aria-hidden", "true");
  const cursor = element.style.cursor;
  Object.assign(box.style, {
    position: "fixed",
    pointerEvents: "none",
    zIndex: "1",
    border: "2px solid currentColor",
    background: "rgb(255 255 255 / 20%)",
    color: "#4488ee",
    boxSizing: "border-box",
  });
  const move = (to: ScreenPoint) => {
    const width = Math.abs(to[0] - from[0]);
    const height = Math.abs(to[1] - from[1]);
    if (Math.hypot(width, height) < 4) return;
    if (!box.isConnected) {
      element.ownerDocument.body.append(box);
      element.style.cursor = "crosshair";
    }
    const rect = element.getBoundingClientRect();
    Object.assign(box.style, {
      left: Math.min(to[0], from[0]) + rect.left + "px",
      top: Math.min(to[1], from[1]) + rect.top + "px",
      width: width + "px",
      height: height + "px",
    });
  };
  return {
    move,
    cancel() {
      if (!box.isConnected) return;
      box.remove();
      element.style.cursor = cursor;
    },
    finish(to: ScreenPoint): CameraStep | undefined {
      const width = Math.abs(to[0] - from[0]);
      const height = Math.abs(to[1] - from[1]);
      if (Math.hypot(width, height) < 4) return;
      const center = midpoint([from, to]);
      const view = viewCenter(camera);
      const [, , viewportWidth, viewportHeight] = camera.projection.viewport;
      const ratio = Math.log(
        Math.max(width / viewportWidth, height / viewportHeight),
      );
      const pan = navigation.beginPan(camera, ...center);
      const fitted = pan(...view);
      const zoom = navigation.beginZoom(fitted, ...view);
      return (fraction) => {
        if (fraction === 1) return zoom(ratio);
        const interim = pan(
          center[0] + (view[0] - center[0]) * fraction,
          center[1] + (view[1] - center[1]) * fraction,
        );
        return navigation.beginZoom(interim, ...view)(ratio * fraction);
      };
    },
  };
};

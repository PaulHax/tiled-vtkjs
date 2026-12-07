import {
  createSceneNavigation,
  createLocalSceneNavigation,
  type SceneCamera,
  type SceneExtent,
  type SceneFrame,
  type SurfaceLayer,
  type Vec3,
} from "tiled-vtkjs/webgpu";

type Options = {
  readonly container: HTMLElement;
  readonly frame: SceneFrame;
  readonly layer: SurfaceLayer;
  readonly camera: SceneCamera;
  readonly terrainClearance?: boolean;
  readonly pickAsset?: (
    camera: SceneCamera,
    cssX: number,
    cssY: number,
  ) => Vec3 | undefined;
  readonly schedulePaint: () => void;
  readonly beginInteraction: () => void;
  readonly endInteraction: () => void;
};

export const installGlobeNavigation = (options: Options) => {
  const { container, frame, layer } = options;
  let camera = options.camera;
  let flight = 0;
  let enabled = true;
  const controller = createSceneNavigation({
    frame,
    groundHeight: options.terrainClearance
      ? (point) => layer.referenceHeightAt(frame, point)
      : undefined,
    pick(view, x, y) {
      if (layer.presentedFrame()?.camera !== view) return undefined;
      const asset = options.pickAsset?.(view, x, y);
      if (asset) return asset;
      const hit = layer.pick(x, y);
      const focal = Math.max(view.projection.fx, view.projection.fy);
      // A coarse fallback can lie far below its curved surface.
      if (hit && hit.patch.errors.chordSag * focal <= hit.rayDepth)
        return hit.drawnPoint;
      return undefined;
    },
  });
  const local = createLocalSceneNavigation();
  let mapped = true;
  const navigation = () => (mapped ? controller : local);
  const pointer = (event: MouseEvent): readonly [number, number] => {
    const rect = container.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  const update = (next: SceneCamera) => {
    if (next === camera) return;
    camera = next;
    options.schedulePaint();
  };
  let drag:
    | {
        readonly id: number;
        readonly move: (x: number, y: number) => SceneCamera;
      }
    | undefined;
  let wheel:
    | {
        readonly x: number;
        readonly y: number;
        readonly move: (ratio: number) => SceneCamera;
        ratio: number;
      }
    | undefined;

  const cancelGestures = () => {
    flight += 1;
    wheel = undefined;
    if (drag) {
      const { id } = drag;
      drag = undefined;
      container.releasePointerCapture(id);
      options.endInteraction();
    }
  };

  container.style.touchAction = "none";
  container.addEventListener("contextmenu", (event) => event.preventDefault());
  container.addEventListener("pointerdown", (event) => {
    if (!enabled || drag || (event.button !== 0 && event.button !== 2)) return;
    const [x, y] = pointer(event);
    const begin =
      event.button === 0 ? navigation().beginPan : navigation().beginOrbit;
    flight += 1;
    wheel = undefined;
    drag = { id: event.pointerId, move: begin(camera, x, y) };
    container.setPointerCapture(event.pointerId);
    options.beginInteraction();
  });
  container.addEventListener("pointermove", (event) => {
    if (drag?.id === event.pointerId) update(drag.move(...pointer(event)));
    else if (wheel) {
      const [x, y] = pointer(event);
      if (x !== wheel.x || y !== wheel.y) wheel = undefined;
    }
  });
  const end = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    options.endInteraction();
  };
  container.addEventListener("pointerup", end);
  container.addEventListener("pointercancel", end);
  container.addEventListener("lostpointercapture", end);
  container.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      if (!enabled || drag || event.deltaY === 0) return;
      flight += 1;
      const [x, y] = pointer(event);
      if (!wheel || wheel.x !== x || wheel.y !== y) {
        wheel = {
          x,
          y,
          move: navigation().beginZoom(camera, x, y),
          ratio: 0,
        };
      }
      const step =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? camera.viewportCssPx[1]
            : 1;
      wheel.ratio += event.deltaY * step * 0.002;
      update(wheel.move(wheel.ratio));
    },
    { passive: false },
  );
  return {
    camera: () => camera,
    setCamera(next: SceneCamera) {
      cancelGestures();
      update(next);
    },
    resizePerspective(
      viewportCssPx: SceneCamera["viewportCssPx"],
      devicePixelRatio: number,
    ) {
      const [width, height] = viewportCssPx;
      const [oldWidth, oldHeight] = camera.viewportCssPx;
      if (
        width <= 0 ||
        height <= 0 ||
        (width === oldWidth &&
          height === oldHeight &&
          devicePixelRatio === camera.devicePixelRatio)
      )
        return;
      cancelGestures();
      const scale = height / oldHeight;
      update({
        ...camera,
        viewportCssPx,
        devicePixelRatio,
        projection: {
          viewport: [0, 0, width, height],
          fx: camera.projection.fx * scale,
          fy: camera.projection.fy * scale,
          cx: width / 2,
          cy: height / 2,
        },
      });
    },
    setEnabled(next: boolean) {
      enabled = next;
      if (!next) cancelGestures();
    },
    fit(target: SceneExtent, georeferenced = true, tilt = 0) {
      cancelGestures();
      mapped = georeferenced;
      update(navigation().fit(camera, target, tilt));
    },
    flyTo(target: SceneExtent) {
      const generation = ++flight;
      wheel = undefined;
      const move = controller.beginFlyTo(camera, target);
      let start: number | undefined;
      const step = (now: number) => {
        if (generation !== flight) return;
        start ??= now;
        const fraction = (now - start) / 400;
        update(move(fraction));
        if (fraction < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    },
  };
};

import {
  easeActive,
  easedValueAt,
  inertiaActive,
  inertiaFromSamples,
  inertiaPointAt,
  type EasedValue,
  type Inertia,
  type PointerSample,
} from "../core/cameraAnimation";
import {
  createSceneNavigation,
  createLocalSceneNavigation,
  ellipsoidPivot,
  type SceneExtent,
  type ZoomFocusRange,
} from "../core/sceneNavigation";
import type { Vec3 } from "../core/geometry";
import {
  containsScenePixel,
  rayThroughCssPixel,
  resizeSceneCamera,
  type SceneCamera,
} from "../core/sceneCamera";
import {
  geodeticToScene,
  sceneToGeodetic,
  type SceneFrame,
} from "../core/sceneFrame";
import type { MemberPickResult } from "../core/streamedMember";
import type { SurfaceHit } from "../surface/surfacePicking";
import type { SurfaceLayer } from "../surface/webgpu/surfaceLayer";
import {
  beginBoxZoom,
  beginTwoContact,
  interactiveTarget,
  keyCameraStep,
  orbitDegrees,
  type ScreenPoint,
  viewCenter,
} from "./freeMapGestures";

type Options = {
  readonly container: HTMLElement;
  readonly frame: SceneFrame;
  readonly surface: () => SurfaceLayer | undefined;
  readonly camera: SceneCamera;
  readonly terrainClearance?: boolean;
  readonly replacements?: () => Iterable<Replacement>;
  readonly pickAsset?: (
    camera: SceneCamera,
    x: number,
    y: number,
  ) => Vec3 | undefined;
  readonly schedulePaint: () => void;
  readonly beginInteraction: () => void;
  readonly endInteraction: () => void;
};

type Replacement = {
  readonly replacementPick?: (
    view: SceneCamera,
    x: number,
    y: number,
  ) => MemberPickResult | null;
  readonly replacementHeight: (point: Vec3) => number | undefined;
};

const replacementGround = (
  frame: SceneFrame,
  replacements: Iterable<Replacement>,
  point: Vec3,
  pivot?: Vec3,
): number | undefined => {
  let ground: number | undefined;
  for (const member of replacements) {
    const fallback = member.replacementHeight(point);
    if (fallback === undefined) continue;
    // Keep the picked elevation while the eye stays on that support level.
    const height =
      pivot && member.replacementHeight(pivot) === fallback
        ? sceneToGeodetic(frame, pivot).height
        : fallback;
    ground = ground === undefined ? height : Math.max(ground, height);
  }
  return ground;
};

const nearestReplacement = (
  replacements: Iterable<Replacement>,
  view: SceneCamera,
  x: number,
  y: number,
): Extract<MemberPickResult, { status: "hit" }> | undefined => {
  let nearest: Extract<MemberPickResult, { status: "hit" }> | undefined;
  for (const member of replacements) {
    const result = member.replacementPick?.(view, x, y);
    if (
      result?.status === "hit" &&
      (!nearest || result.rayDepth < nearest.rayDepth) &&
      member.replacementHeight(result.scenePoint) !== undefined
    )
      nearest = result;
  }
  return nearest;
};

const surfacePivot = (view: SceneCamera, hit: SurfaceHit): Vec3 | undefined => {
  // A coarse fallback can lie far below its curved surface.
  const focal = Math.max(view.projection.fx, view.projection.fy);
  if (hit.patch.errors.chordSag * focal <= hit.rayDepth) return hit.drawnPoint;
};

const pickNavigation = (
  { frame, surface, pickAsset, replacements }: Options,
  view: SceneCamera,
  x: number,
  y: number,
): Vec3 | undefined => {
  if (view.projection.imageViewport && !containsScenePixel(view, x, y)) return;
  const layer = surface();
  const shown = layer?.presentedFrame()?.camera;
  if (
    shown &&
    (shown.eye !== view.eye ||
      shown.forward !== view.forward ||
      shown.up !== view.up ||
      shown.projection !== view.projection)
  )
    return;

  const terrain = layer?.pick(x, y);
  const existing = pickAsset?.(view, x, y);
  if (existing) return existing;

  const members = [...(replacements?.() ?? [])];
  if (!members.length) return terrain && surfacePivot(view, terrain);

  const asset = nearestReplacement(members, view, x, y);
  const hiddenHeight =
    terrain && replacementGround(frame, members, terrain.drawnPoint);
  if (
    terrain &&
    hiddenHeight === undefined &&
    (!asset || terrain.rayDepth <= asset.rayDepth)
  )
    return surfacePivot(view, terrain);
  if (asset) return asset.scenePoint;

  // A hole in the picked geometry still uses the covering content's altitude.
  const point =
    terrain?.drawnPoint ??
    ellipsoidPivot(frame, rayThroughCssPixel(view, x, y));
  const height = hiddenHeight ?? replacementGround(frame, members, point);
  if (height !== undefined)
    return geodeticToScene(frame, { ...sceneToGeodetic(frame, point), height });
};

export const installGlobeNavigation = (options: Options) => {
  const { container, frame, surface } = options;
  const controls = new AbortController();
  const listenerOptions = { signal: controls.signal };
  let camera = options.camera;
  let enabled = true;
  let freeMapGestures = true;
  const controller = createSceneNavigation({
    frame,
    groundHeight: options.terrainClearance
      ? (point, pivot) =>
          replacementGround(
            frame,
            options.replacements?.() ?? [],
            point,
            pivot,
          ) ?? surface()?.referenceHeightAt(frame, point)
      : undefined,
    pick: (view, x, y) => pickNavigation(options, view, x, y),
  });
  const local = createLocalSceneNavigation();
  let mapped = true;
  const navigation = () => (mapped ? controller : local);
  const pointer = (event: MouseEvent): ScreenPoint => {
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
        readonly samples: PointerSample[];
        readonly allowInertia: boolean;
        readonly touch: boolean;
        distance: number;
      }
    | undefined;
  let box: { id: number; gesture: ReturnType<typeof beginBoxZoom> } | undefined;
  let contacts:
    | {
        ids: readonly [number, number];
        points: Map<number, ScreenPoint>;
        move: ReturnType<typeof beginTwoContact>;
      }
    | undefined;
  let wheelFocusRange: ZoomFocusRange | undefined;
  let wheel:
    | {
        readonly x: number;
        readonly y: number;
        readonly move: ReturnType<typeof controller.beginZoom>;
        ratio: number;
        value: number;
        ease: EasedValue | null;
      }
    | undefined;
  let glide:
    | { move: (x: number, y: number) => SceneCamera; inertia: Inertia }
    | undefined;
  let flight:
    | {
        move: (fraction: number) => SceneCamera;
        duration: number;
        startedAt?: number;
      }
    | undefined;

  const advance = (now: number) => {
    if (flight) {
      flight.startedAt ??= now;
      const fraction = Math.min(1, (now - flight.startedAt) / flight.duration);
      update(flight.move(fraction));
      if (fraction === 1) flight = undefined;
    } else if (glide) {
      update(glide.move(...inertiaPointAt(glide.inertia, now)));
      if (!inertiaActive(glide.inertia, now)) glide = undefined;
    } else if (wheel?.ease) {
      wheel.value = easedValueAt(wheel.ease, now);
      update(wheel.move(wheel.value));
      if (!easeActive(wheel.ease, now)) wheel.ease = null;
    }
  };

  const release = (id: number) => {
    if (container.hasPointerCapture(id)) container.releasePointerCapture(id);
  };
  const cancelGestures = () => {
    flight = glide = undefined;
    wheel = undefined;
    const captured = drag
      ? [drag.id]
      : box
        ? [box.id]
        : [...(contacts?.points.keys() ?? [])];
    box?.gesture.cancel();
    drag = box = contacts = undefined;
    for (const id of captured) release(id);
    if (captured.length) options.endInteraction();
  };

  const animateGesture = (move: NonNullable<typeof flight>["move"]) => {
    wheel = glide = undefined;
    flight = {
      move: (fraction) => move(1 - (1 - fraction) ** 2),
      duration: 300,
    };
    options.schedulePaint();
  };

  const touchAction = container.style.touchAction;
  const assignedTabIndex = !container.hasAttribute("tabindex");
  if (assignedTabIndex) container.tabIndex = 0;
  container.style.touchAction = "none";
  container.addEventListener(
    "contextmenu",
    (event) => event.preventDefault(),
    listenerOptions,
  );
  container.addEventListener(
    "pointerdown",
    (event) => {
      if (
        !enabled ||
        box ||
        contacts ||
        (event.button !== 0 && event.button !== 2)
      )
        return;
      if (freeMapGestures && interactiveTarget(event.target)) return;
      const point = pointer(event);
      const [x, y] = point;
      if (drag) {
        if (!freeMapGestures || event.pointerType !== "touch" || !drag.touch)
          return;
        const first = drag.samples.at(-1)!;
        const firstPoint: ScreenPoint = [first.x, first.y];
        const ids = [drag.id, event.pointerId] as const;
        contacts = {
          ids,
          points: new Map([
            [ids[0], firstPoint],
            [ids[1], point],
          ]),
          move: beginTwoContact(navigation(), camera, [firstPoint, point]),
        };
        drag = undefined;
        container.setPointerCapture(event.pointerId);
        return;
      }
      flight = glide = undefined;
      wheel = undefined;
      container.setPointerCapture(event.pointerId);
      options.beginInteraction();
      if (freeMapGestures) container.focus({ preventScroll: true });
      if (
        freeMapGestures &&
        event.pointerType === "mouse" &&
        event.button === 0
      ) {
        if (event.shiftKey) {
          box = {
            id: event.pointerId,
            gesture: beginBoxZoom(navigation(), camera, point, container),
          };
          event.preventDefault();
          return;
        }
        if (event.ctrlKey) {
          const rotate = orbitDegrees(navigation(), camera, viewCenter(camera));
          drag = {
            id: event.pointerId,
            move: (nextX, nextY) =>
              rotate((nextX - x) * 0.8, (y - nextY) * 0.5),
            samples: [{ t: event.timeStamp, x, y }],
            distance: 0,
            touch: false,
            allowInertia: false,
          };
          event.preventDefault();
          return;
        }
      }
      const begin =
        event.button === 0 ? navigation().beginPan : navigation().beginOrbit;
      drag = {
        id: event.pointerId,
        move: begin(camera, x, y),
        samples: [{ t: event.timeStamp, x, y }],
        distance: 0,
        touch: event.pointerType === "touch",
        allowInertia: true,
      };
    },
    listenerOptions,
  );
  container.addEventListener(
    "pointermove",
    (event) => {
      if (box?.id === event.pointerId) {
        box.gesture.move(pointer(event));
        return;
      }
      if (contacts?.points.has(event.pointerId)) {
        contacts.points.set(event.pointerId, pointer(event));
        const first = contacts.points.get(contacts.ids[0]);
        const second = contacts.points.get(contacts.ids[1]);
        if (first && second) update(contacts.move([first, second]));
        return;
      }
      if (drag?.id === event.pointerId) {
        const [x, y] = pointer(event);
        const last = drag.samples.at(-1)!;
        drag.distance += Math.hypot(x - last.x, y - last.y);
        drag.samples.push({ t: event.timeStamp, x, y });
        while (
          drag.samples.length > 1 &&
          event.timeStamp - drag.samples[0]!.t > 160
        )
          drag.samples.shift();
        update(drag.move(x, y));
      } else if (wheel && !wheel.ease) {
        const [x, y] = pointer(event);
        if (x !== wheel.x || y !== wheel.y) wheel = undefined;
      }
    },
    listenerOptions,
  );
  const end = (event: PointerEvent) => {
    if (box?.id === event.pointerId) {
      const { gesture } = box;
      box = undefined;
      gesture.cancel();
      options.endInteraction();
      if (event.type === "pointerup") {
        const move = gesture.finish(pointer(event));
        if (move) animateGesture(move);
      }
      return;
    }
    if (contacts?.points.delete(event.pointerId)) {
      if (!contacts.points.size) {
        contacts = undefined;
        options.endInteraction();
      }
      return;
    }
    if (drag?.id !== event.pointerId) return;
    if (event.type === "pointerup" && drag.allowInertia) {
      const inertia = inertiaFromSamples(drag.samples, event.timeStamp, {
        dragDistance: drag.distance,
      });
      if (inertia) {
        glide = { inertia, move: drag.move };
        options.schedulePaint();
      }
    }
    drag = undefined;
    options.endInteraction();
  };
  container.addEventListener("pointerup", end, listenerOptions);
  container.addEventListener("pointercancel", end, listenerOptions);
  container.addEventListener("lostpointercapture", end, listenerOptions);
  container.addEventListener(
    "keydown",
    (event) => {
      if (!enabled || !freeMapGestures) return;
      if (box && event.key === "Escape") {
        event.preventDefault();
        cancelGestures();
        return;
      }
      if (drag || box || contacts) return;
      const move = keyCameraStep(navigation(), camera, event);
      if (!move) return;
      event.preventDefault();
      animateGesture(move);
    },
    listenerOptions,
  );
  container.addEventListener(
    "dblclick",
    (event) => {
      if (!enabled || !freeMapGestures || interactiveTarget(event.target))
        return;
      event.preventDefault();
      const zoom = navigation().beginZoom(camera, ...pointer(event));
      const ratio = event.shiftKey ? Math.LN2 : -Math.LN2;
      animateGesture((fraction) => zoom(ratio * fraction));
    },
    listenerOptions,
  );
  container.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      if (!enabled || drag || box || contacts || event.deltaY === 0) return;
      advance(event.timeStamp);
      flight = glide = undefined;
      const [x, y] = pointer(event);
      if (!wheel || wheel.x !== x || wheel.y !== y) {
        wheel = {
          x,
          y,
          move: navigation().beginZoom(camera, x, y, wheelFocusRange),
          ratio: 0,
          value: 0,
          ease: null,
        };
      }
      const step =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? camera.viewportCssPx[1]
            : 1;
      const ratio = wheel.ratio + event.deltaY * step * 0.002;
      const limited = wheel.move.limitRatio?.(ratio) ?? ratio;
      if (limited === wheel.ratio) return;
      wheel.ratio = limited;
      if (event.deltaMode === 0 && Math.abs(event.deltaY) < 50) {
        wheel.ease = null;
        wheel.value = wheel.ratio;
        update(wheel.move(wheel.value));
      } else {
        wheel.ease = {
          from: wheel.value,
          to: wheel.ratio,
          startedAt: event.timeStamp,
          durationMs: 120,
        };
        options.schedulePaint();
      }
    },
    { ...listenerOptions, passive: false },
  );
  return {
    dispose() {
      cancelGestures();
      controls.abort();
      container.style.touchAction = touchAction;
      if (assignedTabIndex && container.tabIndex === 0)
        container.removeAttribute("tabindex");
    },
    camera: () => camera,
    advance,
    animating: () => Boolean(flight || glide || wheel?.ease),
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
      update(resizeSceneCamera(camera, viewportCssPx, devicePixelRatio));
    },
    setWheelFocusRange(range: ZoomFocusRange | undefined) {
      if (
        range?.[0] === wheelFocusRange?.[0] &&
        range?.[1] === wheelFocusRange?.[1]
      )
        return;
      wheelFocusRange = range;
      wheel = undefined;
    },
    /** Free-map input shortcuts. Basic pan, orbit and wheel remain available. */
    setFreeMapGestures(next: boolean) {
      if (freeMapGestures === next) return;
      freeMapGestures = next;
      cancelGestures();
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
      cancelGestures();
      flight = { move: controller.beginFlyTo(camera, target), duration: 400 };
      options.schedulePaint();
    },
  };
};

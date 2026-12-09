import { describe, expect, it } from "vitest";

import {
  ecefToGeodetic,
  geodeticFromDegrees,
  geodeticToEcef,
  WGS84_A,
  WGS84_B,
} from "./ellipsoid";
import type { Vec3 } from "./geometry";
import { isBelowHorizon, occludeeFromPositions } from "./horizon";
import {
  orientedBoxOfPoints,
  boxIntersectsPlanes,
  type OrientedBox,
} from "./orientedBox";
import {
  adjustSceneCameraImage,
  containsScenePixel,
  cullingPlanes,
  lookAt,
  projectedErrorCssPx,
  projectionMatrix,
  projectToCssPx,
  rayThroughCssPixel,
  resizeSceneCamera,
  viewRotationMatrix,
  type CameraCalibration,
} from "./sceneCamera";
import {
  createSceneFrame,
  geodeticToScene,
  sceneToGeodetic,
  sceneUp,
} from "./sceneFrame";
import {
  chordSag,
  describeFlatPatch,
  f32Step,
  tessellatePatch,
} from "../surface/surfacePatch";
import { createSurfaceCut, surfaceDescription } from "../surface/surfaceCut";
import {
  MAX_MERCATOR_LATITUDE,
  tileContaining,
  tileKey,
  type TileId,
} from "./webMercator";

const DEG = Math.PI / 180;

describe("WGS84 conversions", () => {
  it.each([
    [0, 0, 0],
    [-122.4194, 37.7749, 12.5],
    [179.9, -89.999, -11000],
    [10, 90, 0],
    [45, 60, 2e7],
  ])("round-trips lon %f lat %f h %f", (lon, lat, h) => {
    const g = geodeticFromDegrees(lon, lat, h);
    const back = ecefToGeodetic(geodeticToEcef(g));
    expect(Math.abs(back.latitude - g.latitude)).toBeLessThan(1e-12);
    expect(Math.abs(back.height - h)).toBeLessThan(1e-6);
    if (Math.abs(lat) < 90) {
      expect(Math.abs(back.longitude - g.longitude)).toBeLessThan(1e-12);
    }
  });
});

describe("scene frame", () => {
  const frame = createSceneFrame(geodeticFromDegrees(-122.4194, 37.7749, 10));

  it("puts the origin at zero with up along +z", () => {
    const origin = geodeticToScene(frame, frame.origin);
    expect(Math.hypot(...origin)).toBeLessThan(1e-9);
    const above = geodeticToScene(frame, { ...frame.origin, height: 11 });
    expect(above[2]).toBeCloseTo(1, 9);
    expect(sceneUp(frame, origin)[2]).toBeCloseTo(1, 12);
  });

  it("keeps distant points on the true ellipsoid", () => {
    const far = geodeticFromDegrees(-100, 40, 0);
    const scene = geodeticToScene(frame, far);
    // About 2,000 km away the ground has fallen far below the origin's plane.
    expect(scene[2]).toBeLessThan(-200_000);
    const back = sceneToGeodetic(frame, scene);
    expect(Math.abs(back.height)).toBeLessThan(1e-6);
  });
});

describe("scene camera", () => {
  const camera = lookAt([10, -20, 30], [0, 0, 0], [0, 0, 1], {
    viewportCssPx: [640, 480],
  });

  it("projects points on a pixel ray back to that pixel", () => {
    const ray = rayThroughCssPixel(camera, 123.25, 400.5);
    const p: Vec3 = [
      ray.origin[0] + ray.direction[0] * 57,
      ray.origin[1] + ray.direction[1] * 57,
      ray.origin[2] + ray.direction[2] * 57,
    ];
    const pixel = projectToCssPx(camera, p)!;
    expect(pixel[0]).toBeCloseTo(123.25, 9);
    expect(pixel[1]).toBeCloseTo(400.5, 9);
  });

  it("matches the GPU matrices and gives reversed depth near/z", () => {
    const view = viewRotationMatrix(camera);
    const projection = projectionMatrix(camera);
    const p: Vec3 = [3, 4, -2];
    const v = [
      p[0] - camera.eye[0],
      p[1] - camera.eye[1],
      p[2] - camera.eye[2],
      1,
    ];
    const apply = (m: Float32Array, x: number[]) =>
      [0, 1, 2, 3].map((r) =>
        [0, 1, 2, 3].reduce((s, c) => s + m[c * 4 + r]! * x[c]!, 0),
      );
    const clip = apply(projection, apply(view, v));
    const [w, h] = camera.viewportCssPx;
    const expected = projectToCssPx(camera, p)!;
    expect(((clip[0]! / clip[3]! + 1) / 2) * w).toBeCloseTo(expected[0], 3);
    expect(((1 - clip[1]! / clip[3]!) / 2) * h).toBeCloseTo(expected[1], 3);
    const depth = Math.hypot(...[0, 1, 2].map((i) => v[i]!));
    expect(clip[2]! / clip[3]!).toBeGreaterThan(0);
    expect(clip[2]! / clip[3]!).toBeLessThan(camera.near / (depth * 0.5));
  });

  it("culls boxes outside the view and keeps boxes inside", () => {
    const planes = cullingPlanes(camera);
    const box = (c: Vec3) =>
      orientedBoxOfPoints(
        Float64Array.from([...c, c[0] + 1, c[1] + 1, c[2] + 1]),
        [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
      );
    expect(boxIntersectsPlanes(box([0, 0, 0]), planes)).toBe(true);
    expect(boxIntersectsPlanes(box([200, 200, 200]), planes)).toBe(false);
    expect(boxIntersectsPlanes(box([20, -40, 60]), planes)).toBe(false);
  });
});

describe("whole-canvas calibrated camera", () => {
  const calibration: CameraCalibration = {
    imageSizePx: [1600, 900],
    viewportCssPx: [0, 225, 800, 450],
    fx: 1200,
    fy: 1200,
    cx: 800,
    cy: 450,
    ndcWarp: [1, 0, 0, 0, 1, 0, 0, 2 / 3, 1],
  };
  const camera = (included: CameraCalibration = calibration) =>
    lookAt([0, 0, 0], [0, 0, -1], [0, 1, 0], {
      viewportCssPx: [800, 900],
      calibration: included,
    });
  const canvas = () => camera({ ...calibration, renderViewport: "canvas" });
  const interior: Vec3 = [36, 45, -100];
  const margin: Vec3 = [250 / 3, 225, -100];
  const behind: Vec3 = [0, 300, 100];

  function closeTo(
    actual: readonly number[] | null,
    expected: readonly number[],
  ) {
    expect(actual).not.toBeNull();
    expected.forEach((value, index) =>
      expect(actual?.[index]).toBeCloseTo(value, 10),
    );
  }

  it("preserves the deliberate image viewport and rejects a horizon through the authored image", () => {
    const cropped = camera();
    expect(cropped.projection.viewport).toEqual([0, 225, 800, 450]);
    expect(containsScenePixel(cropped, 500, 180)).toBe(false);
    closeTo(projectToCssPx(cropped, interior), [520, 300]);
    expect(() =>
      camera({
        ...calibration,
        renderViewport: "canvas",
        ndcWarp: [1, 0, 0, 0, 1, 0, 0, 2, 1],
      }),
    ).toThrow(/crosses the horizon/);
  });

  it("uniformly resizes an off-center deliberate crop without changing its original fit", () => {
    const original = camera({
      ...calibration,
      viewportCssPx: [50, 60, 400, 360],
    });
    const resized = resizeSceneCamera(original, [1000, 1200], 1);
    expect(resized.projection.viewport).toEqual([62.5, 112.5, 500, 450]);
    expect(resized.projection.fx).toBe(375);
    expect(resized.projection.fy).toBe(600);
    expect(containsScenePixel(resized, 50, 200)).toBe(false);
    const short = resizeSceneCamera(resized, [1600, 450], 2);
    const back = resizeSceneCamera(short, [800, 900], 1);
    expect(back.projection.viewport).toEqual(original.projection.viewport);
    closeTo(
      projectToCssPx(back, interior),
      projectToCssPx(original, interior)!,
    );
  });

  it("projects and picks margin rays up to the physical horizon", () => {
    const view = canvas();
    expect(view.projection.viewport).toEqual([0, 0, 800, 900]);
    expect(view.projection.imageViewport).toEqual([0, 225, 800, 450]);
    closeTo(projectToCssPx(view, interior), [520, 300]);
    closeTo(projectToCssPx(view, margin), [500, 180]);
    const length = Math.hypot(5 / 6, 9 / 4, -1);
    closeTo(rayThroughCssPixel(view, 500, 180).direction, [
      5 / 6 / length,
      9 / 4 / length,
      -1 / length,
    ]);
    expect(containsScenePixel(view, 500, 180)).toBe(true);
    expect(containsScenePixel(view, 400, 112.5)).toBe(false);
    expect(containsScenePixel(view, 400, 100)).toBe(false);
    expect(() => rayThroughCssPixel(view, 400, 100)).toThrow(/horizon/);
    expect(projectToCssPx(view, behind)).toBeNull();
    const planes = cullingPlanes(view);
    const inside = (point: Vec3) =>
      planes.every(
        ({ normal, d }) =>
          normal.reduce(
            (value, component, index) => value + component * point[index]!,
            d,
          ) >= 0,
      );
    expect(inside(margin)).toBe(true);
    expect(inside(behind)).toBe(false);
    const error = projectedErrorCssPx(view, 1, 100);
    expect(error).toBeGreaterThan(0);
    expect(error).toBeLessThan(100);
  });

  it("translates absolute lock adjustments and recomputes a uniform fit on resize", () => {
    const view = canvas();
    const adjusted = adjustSceneCameraImage(view, 0.75, [0.1, 1 / 15]);
    closeTo(projectToCssPx(adjusted, interior), [530, 307.5]);
    closeTo(projectToCssPx(adjusted, margin), [515, 217.5]);
    expect(containsScenePixel(adjusted, 400, 166)).toBe(false);
    expect(containsScenePixel(adjusted, 400, 168)).toBe(true);
    const resized = resizeSceneCamera(view, [1000, 1200], 2);
    expect(resized.devicePixelRatio).toBe(2);
    expect(resized.projection.viewport).toEqual([0, 0, 1000, 1200]);
    expect(resized.projection.imageViewport).toEqual([0, 318.75, 1000, 562.5]);
    expect(resized.projection.fx).toBe(750);
    expect(resized.projection.fy).toBe(750);
    closeTo(projectToCssPx(resized, interior), [650, 412.5]);
    closeTo(projectToCssPx(resized, margin), [625, 262.5]);
    const resizedAdjusted = resizeSceneCamera(adjusted, [1000, 1200], 2);
    closeTo(projectToCssPx(resizedAdjusted, interior), [662.5, 419.375]);
    const readjusted = adjustSceneCameraImage(resizedAdjusted, 1, [0, 0]);
    closeTo(projectToCssPx(readjusted, interior), [650, 412.5]);
  });

  it("keeps the authored branch even when panning moves the horizon past the canvas center", () => {
    const shifted = adjustSceneCameraImage(canvas(), 1, [0, -1]);
    closeTo(projectToCssPx(shifted, interior), [520, 750]);
    expect(containsScenePixel(shifted, 400, 450)).toBe(false);
    expect(containsScenePixel(shifted, 520, 750)).toBe(true);
  });
});

describe("horizon culling", () => {
  const camera = geodeticToEcef(geodeticFromDegrees(0, 0, 1_000_000));
  const occludeeAt = (lon: number, lat: number, h = 0, minimum = 0) => {
    const p = geodeticToEcef(geodeticFromDegrees(lon, lat, h));
    return occludeeFromPositions(p, p, minimum)!;
  };

  it("hides the far side and keeps the near side", () => {
    expect(isBelowHorizon(camera, occludeeAt(180, 0))).toBe(true);
    expect(isBelowHorizon(camera, occludeeAt(5, 5))).toBe(false);
  });

  it("follows the geometric horizon", () => {
    // From 1,000 km the horizon is acos(R / (R + h)) away, about 29.7 degrees.
    const horizon = Math.acos(WGS84_A / (WGS84_A + 1_000_000)) / DEG;
    expect(isBelowHorizon(camera, occludeeAt(horizon - 1, 0))).toBe(false);
    expect(isBelowHorizon(camera, occludeeAt(horizon + 1, 0))).toBe(true);
    // A tall peak just past the horizon still shows.
    expect(isBelowHorizon(camera, occludeeAt(horizon + 1, 0, 30_000))).toBe(
      false,
    );
  });

  it("does not cull a camera below the shrunk ellipsoid", () => {
    const underwater = geodeticToEcef(geodeticFromDegrees(0, 0, -5000));
    expect(isBelowHorizon(underwater, occludeeAt(0.01, 0, -6000, -11000))).toBe(
      false,
    );
  });
});

describe("surface patches", () => {
  const frame = createSceneFrame(geodeticFromDegrees(-122.4194, 37.7749, 0));

  it("measures chord sag and f32 steps", () => {
    expect(chordSag((2 * Math.PI) / 32)).toBeGreaterThan(30_000);
    expect(chordSag((2 * Math.PI) / 32)).toBeLessThan(31_000);
    expect(f32Step(611)).toBe(2 ** -14);
    expect(f32Step(38)).toBe(2 ** -18);
  });

  it("reaches the poles and shares edges exactly with neighbors", () => {
    const left = tessellatePatch(frame, { z: 2, x: 1, y: 0 }, { segments: 8 });
    const right = tessellatePatch(frame, { z: 2, x: 2, y: 0 }, { segments: 8 });
    const side = 11;
    const at = (patch: typeof left, i: number, j: number): Vec3 => {
      const k = (j * side + i) * 3;
      return [
        patch.scenePositions[k]!,
        patch.scenePositions[k + 1]!,
        patch.scenePositions[k + 2]!,
      ];
    };
    for (let j = 1; j <= 9; j += 1) {
      expect(at(left, 9, j)).toEqual(at(right, 1, j));
    }
    const pole = sceneToGeodetic(frame, at(left, 5, 0));
    expect(pole.latitude).toBeCloseTo(Math.PI / 2, 9);
    expect(left.uvs[5 * 2 + 1]).toBe(-1);
    const edge = sceneToGeodetic(frame, at(left, 5, 1));
    expect(edge.latitude).toBeCloseTo(MAX_MERCATOR_LATITUDE, 12);
  });

  it.each([
    [{ z: 0, x: 0, y: 0 }, 2, 0],
    [{ z: 1, x: 1, y: 0 }, 64, 1_000],
    [{ z: 4, x: 0, y: 15 }, 16, 0],
    [{ z: 5, x: 31, y: 15 }, 8, 60],
    [{ z: 13, x: 4228, y: 2785 }, 32, 3],
    [{ z: 30, x: 1_073_741_823, y: 536_870_912 }, 32, 0],
  ] as const)(
    "bounds the flat grid, including its skirt and caps, at %j",
    (tile, segments, dataError) => {
      const mesh = tessellatePatch(frame, tile, { segments, dataError });
      const description = describeFlatPatch(frame, tile, segments, dataError);

      const side = segments + 3;
      const outside = (box: OrientedBox, offset: number) =>
        Math.max(
          ...box.axes.map(
            (axis, a) =>
              Math.abs(
                axis.reduce(
                  (projected, direction, c) =>
                    projected +
                    direction *
                      (mesh.scenePositions[offset + c]! - box.center[c]!),
                  0,
                ),
              ) - box.halfExtents[a]!,
          ),
        );
      let maxOutside = -Infinity;
      let maxSurfaceOutside = -Infinity;
      for (let j = 0; j < side; j += 1) {
        for (let i = 0; i < side; i += 1) {
          const offset = (j * side + i) * 3;
          maxOutside = Math.max(
            maxOutside,
            outside(description.bounds, offset),
          );
          if (i > 0 && j > 0 && i < side - 1 && j < side - 1) {
            maxSurfaceOutside = Math.max(
              maxSurfaceOutside,
              outside(description.surfaceBounds, offset),
            );
          }
        }
      }

      expect(maxOutside).toBeLessThanOrEqual(0);
      expect(maxSurfaceOutside).toBeLessThanOrEqual(0);
      for (const axis of [0, 1, 2] as const) {
        expect(description.bounds.halfExtents[axis]).toBeCloseTo(
          mesh.bounds.halfExtents[axis],
          6,
        );
        expect(description.surfaceBounds.halfExtents[axis]).toBeCloseTo(
          mesh.surfaceBounds.halfExtents[axis],
          6,
        );
      }
      expect(description.errors).toEqual(mesh.errors);
      expect(description.geometricError).toBe(mesh.geometricError);
    },
  );

  it("drops ordinary ring vertices below the edge as skirts", () => {
    const patch = tessellatePatch(
      frame,
      { z: 10, x: 163, y: 395 },
      { segments: 8 },
    );
    const side = 11;
    const height = (i: number, j: number) => {
      const k = (j * side + i) * 3;
      return sceneToGeodetic(frame, [
        patch.scenePositions[k]!,
        patch.scenePositions[k + 1]!,
        patch.scenePositions[k + 2]!,
      ]).height;
    };
    expect(height(5, 1)).toBeCloseTo(0, 6);
    expect(height(5, 0)).toBeLessThan(-0.03);
  });
});

describe("surface selection", () => {
  const frame = createSceneFrame(geodeticFromDegrees(-122.4194, 37.7749, 0));
  const cache = new Map<string, ReturnType<typeof tessellatePatch>>();
  const patch = (tile: TileId) => {
    const key = tileKey(tile);
    let p = cache.get(key);
    if (!p)
      cache.set(key, (p = tessellatePatch(frame, tile, { segments: 16 })));
    return p;
  };

  const select = (camera: ReturnType<typeof lookAt>) => {
    const cut = createSurfaceCut({
      frame,
      maximumPatches: 384,
      maximumZoom: 24,
      maximumDataZoom: 24,
      maximumErrorCssPx: 1,
      describe: patch,
      imagery: () => [],
      contentState: () => "ready",
    });
    let frameNumber = 0;
    do {
      cut.update(camera, ++frameNumber);
    } while (cut.descriptionPending());
    const list = cut.engine.displayed;
    return {
      drawn: Array.from({ length: list.size }, (_, i) =>
        surfaceDescription(list.get(i).node),
      ),
    };
  };

  const cameraAbove = (altitude: number) =>
    lookAt(
      geodeticToScene(frame, geodeticFromDegrees(-122.4194, 37.7749, altitude)),
      geodeticToScene(frame, frame.origin),
      [0, 1, 0],
      { viewportCssPx: [640, 480] },
    );

  it("keeps a whole-earth view round with a handful of patches", () => {
    const camera = cameraAbove(2e7);
    const selection = select(camera);
    expect(selection.drawn.length).toBeGreaterThan(0);
    expect(selection.drawn.length).toBeLessThanOrEqual(16);
    for (const drawn of selection.drawn) {
      const distance = Math.hypot(
        ...[0, 1, 2].map(
          (c) => drawn.surfaceBounds.center[c]! - camera.eye[c]!,
        ),
      );
      expect(
        projectedErrorCssPx(camera, drawn.errors.chordSag, distance),
      ).toBeLessThan(2);
    }
  });

  it("horizon-culls only patches with no visible vertex", () => {
    const cameraEcef = geodeticToEcef(
      geodeticFromDegrees(-122.4194, 37.7749, 1_000_000),
    );
    const radii = [WGS84_A, WGS84_A, WGS84_B];
    const a = [0, 1, 2].map((c) => cameraEcef[c]! / radii[c]!);
    let culled = 0;
    let closestToHorizon = 0;
    for (let x = 0; x < 16; x += 1) {
      for (let y = 0; y < 16; y += 1) {
        const p = patch({ z: 4, x, y });
        if (!p.occludee || !isBelowHorizon(cameraEcef, p.occludee)) continue;
        culled += 1;
        for (let k = 0; k < p.scenePositions.length; k += 3) {
          const v = geodeticToEcef(
            sceneToGeodetic(frame, [
              p.scenePositions[k]!,
              p.scenePositions[k + 1]!,
              p.scenePositions[k + 2]!,
            ]),
          );
          // Hidden means the sight line enters the ellipsoid before reaching
          // the vertex. Scaling by the radii maps the ellipsoid to the unit
          // sphere and keeps segments straight.
          const b = [0, 1, 2].map((c) => v[c]! / radii[c]!);
          const d = [0, 1, 2].map((c) => b[c]! - a[c]!);
          const along =
            -[0, 1, 2].reduce((s, c) => s + a[c]! * d[c]!, 0) /
            d.reduce((s, c) => s + c * c, 0);
          const t = Math.max(0, Math.min(0.999, along));
          const closest = Math.hypot(
            ...[0, 1, 2].map((c) => a[c]! + t * d[c]!),
          );
          closestToHorizon = Math.max(closestToHorizon, closest);
        }
      }
    }
    expect(culled).toBeGreaterThan(100);
    expect(closestToHorizon).toBeLessThan(1);
  });

  it("splits below a typical DEM's deepest level when the eye is a centimeter up", () => {
    const ground = geodeticFromDegrees(-100, 40, 0);
    const point = geodeticToScene(frame, ground);
    const eye = geodeticToScene(frame, { ...ground, height: 0.01 });
    const north = geodeticToScene(frame, geodeticFromDegrees(-100, 40.001, 0));
    const camera = lookAt(
      eye,
      point,
      [north[0] - point[0], north[1] - point[1], north[2] - point[2]],
      {
        viewportCssPx: [640, 480],
      },
    );
    const selection = select(camera);
    const below = tileContaining(ground.longitude, ground.latitude, 15);
    const deepest = Math.max(...selection.drawn.map((p) => p.tile.z));
    expect(deepest).toBeGreaterThan(below.z);
    expect(selection.drawn.length).toBeLessThan(64);
  });
});

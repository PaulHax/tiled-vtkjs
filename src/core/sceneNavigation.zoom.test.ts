import { expect, it } from "vitest";
import type { Vec3 } from "./geometry";
import { lookAt, projectToCssPx, rayThroughCssPixel } from "./sceneCamera";
import { createSceneFrame } from "./sceneFrame";
import { createSceneNavigation } from "./sceneNavigation";

it("limits an anchored zoom by view depth and reverses immediately at either end", () => {
  const frame = createSceneFrame({ longitude: 0, latitude: 0, height: 0 });
  const camera = lookAt([0, 0, 120], [0, 0, 0], [0, 1, 0], {
    viewportCssPx: [768, 580],
  });
  const x = 513;
  const y = 337;
  const { origin, direction } = rayThroughCssPixel(camera, x, y);
  const length = -origin[2] / direction[2];
  const pivot: Vec3 = [
    origin[0] + direction[0] * length,
    origin[1] + direction[1] * length,
    0,
  ];
  const navigation = createSceneNavigation({ frame, pick: () => pivot });
  const zoom = navigation.beginZoom(camera, x, y, [3, 960]);
  const close = zoom(-20);
  const far = zoom(20);
  expect(close.focusDistance).toBeCloseTo(3);
  expect(far.focusDistance).toBeCloseTo(960);
  for (const view of [close, far]) {
    const point = projectToCssPx(view, pivot);
    expect(point?.[0]).toBeCloseTo(x);
    expect(point?.[1]).toBeCloseTo(y);
  }
  const limit = zoom.limitRatio!;
  expect(zoom(limit(-20) + 0.01).focusDistance).toBeGreaterThan(3);
  expect(zoom(limit(20) - 0.01).focusDistance).toBeLessThan(960);
  expect(navigation.beginZoom(camera, x, y)(3).focusDistance).toBeGreaterThan(
    960,
  );
});

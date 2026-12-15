import { expect, it } from "vitest";

import type { Vec3 } from "../core/geometry";
import { lookAt } from "../core/sceneCamera";
import { imageryTileWithFalloff } from "./imageryFalloff";

const viewCamera = lookAt([0, 0, 1000], [1000, 0, 0], [0, 0, 1], {
  viewportCssPx: [480, 300],
  verticalFov: Math.PI / 3,
});
const down: Vec3 = [0, 0, -1];
// Keep the nearest point 2 km away at 60 degrees from nadir for any width.
const separation = 2000;
const midpoint: Vec3 = [separation * Math.sin(Math.PI / 3), 0, 0];
const facingBox = (width: number) => ({
  center: midpoint,
  axes: [
    [0.5, 0, Math.sqrt(3) / 2],
    [0, 1, 0],
    [-Math.sqrt(3) / 2, 0, 0.5],
  ] as [Vec3, Vec3, Vec3],
  halfExtents: [width / 2, width / 2, 0] as Vec3,
});
const tilePixels = 256;
const fx = Math.max(viewCamera.projection.fx, viewCamera.projection.fy);
const widthForTexelSize = (texelCssPx: number) =>
  (texelCssPx * separation * tilePixels) / fx;

it("applies falloff at the imagery ceiling when terrain zooms farther", () => {
  // Three zoom levels of falloff start at 14 because finer imagery would
  // oversample.
  const fixtureSource = { tileSize: tilePixels, maxZoom: 14 };
  const mapTile = { z: 16, x: 4 * 1000 + 3, y: 4 * 2000 + 1 };
  const imageryAtMaxZoom = imageryTileWithFalloff(
    viewCamera,
    down,
    3,
    fixtureSource,
    { z: 14, x: 1000, y: 2000 },
    facingBox(widthForTexelSize(1.5)),
  );
  expect(imageryAtMaxZoom).toEqual({ z: 11, x: 125, y: 250 });
  expect(
    imageryTileWithFalloff(
      viewCamera,
      down,
      3,
      fixtureSource,
      mapTile,
      facingBox(widthForTexelSize(0.375)),
    ),
  ).toEqual(imageryAtMaxZoom);
});

it("leaves tile coordinates unchanged when falloff is disabled", () => {
  const mapTile = { z: 16, x: 7, y: 9 };
  expect(
    imageryTileWithFalloff(
      viewCamera,
      down,
      0,
      { tileSize: tilePixels, maxZoom: 14 },
      mapTile,
      facingBox(widthForTexelSize(0.375)),
    ),
  ).toEqual(mapTile);
});

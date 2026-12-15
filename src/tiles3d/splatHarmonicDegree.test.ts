import { expect, it } from "vitest";

import { IDENTITY } from "../core/mat4";
import type { DecodedGaussianPrimitive } from "./decode/types";
import { packSplatPages, splatTileHarmonicDegree } from "./splatPageData";

const meshPrimitive = (
  shOrder: 0 | 1 | 2 | 3,
  tileX: number,
): DecodedGaussianPrimitive => ({
  kind: "gaussian",
  positions: Float32Array.of(tileX, 0, 0),
  rotations: Float32Array.of(0, 0, 0, 1),
  scales: Float32Array.of(0.1, 0.1, 0.1),
  opacities: Float32Array.of(0.8),
  sphericalHarmonics: new Float32Array(3 * (shOrder + 1) ** 2).fill(0.25),
  harmonicDegree: shOrder,
  profile: {
    kernel: "ellipse",
    colorSpace: "srgb_rec709_display",
    projection: "perspective",
    sortingMethod: "cameraDistance",
  },
  modelToScene: Float64Array.from(IDENTITY),
});

const encode = (primitives: readonly DecodedGaussianPrimitive[]) =>
  packSplatPages(primitives, {
    id: "tile",
    depth: 0,
    eye: [0, 0, 10],
    coverageCutoff: 0.5,
    harmonicDegree: 3,
  });

it("uses the largest harmonic degree in the tile", () => {
  expect(splatTileHarmonicDegree(encode([meshPrimitive(0, 0)]))).toBe(0);
  expect(
    splatTileHarmonicDegree(encode([meshPrimitive(0, 0), meshPrimitive(3, 1)])),
  ).toBe(3);
  expect(
    splatTileHarmonicDegree(
      encode([meshPrimitive(1, 0), meshPrimitive(3, 1), meshPrimitive(2, 2)]),
    ),
  ).toBe(3);
});

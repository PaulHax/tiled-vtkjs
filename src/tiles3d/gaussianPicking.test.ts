import { expect, it } from "vitest";

import { lookAt } from "../core/sceneCamera";
import { pickGaussian } from "./gaussianPicking";
import { SPLAT_TUPLE_FLOATS } from "./splatPageData";

const camera = lookAt([0, 0, 0], [0, 0, -1], [0, 1, 0], {
  viewportCssPx: [200, 200],
  verticalFov: Math.PI / 2,
  near: 0.1,
});

// At depth 10, a unit standard deviation projects to ten CSS pixels.
const page = (depth: number, alpha: number, opacity = 1) => {
  const tuples = new Float32Array(SPLAT_TUPLE_FLOATS);
  tuples.set([0, 0, 0, alpha]);
  tuples.set([1, 1, 1], 4);
  tuples.set([1, 0, 0, 0], 8);
  return { origin: [0, 0, -depth] as const, opacity, tuples };
};

const pick = (offset: number, cutoff: number, alpha = 1, opacity = 1) =>
  pickGaussian(
    camera,
    100 + offset,
    100,
    [page(10, alpha, opacity)],
    [0, 0, 0],
    cutoff,
  );

it("limits ordinary splats to three standard deviations", () => {
  expect(pick(30, 1 / 255)?.status).toBe("hit");
  expect(pick(32, 1 / 255)?.status).toBe("miss");
});

it("rejects a zero-area quad when the cutoff equals its peak", () => {
  expect(pick(0, 1 / 255, 1 / 255)?.status).toBe("miss");
  expect(pick(0, 0.5, 1, 0.5)?.status).toBe("miss");
  expect(pick(0, 0.49, 1, 0.5)?.status).toBe("hit");
});

it("applies the active cutoff to projected power opacity after the page fade", () => {
  // At one standard deviation a power of two gives alpha ~0.845.
  expect(pick(10, 0.4, 2, 0.5)?.status).toBe("hit");
  expect(pick(10, 0.45, 2, 0.5)?.status).toBe("miss");
  expect(pick(0, 0, 0.001)?.status).toBe("hit");
  expect(pick(0, 0, 0)?.status).toBe("miss");
});

it("picks through a foreground page below the cutoff", () => {
  const hit = pickGaussian(
    camera,
    100,
    100,
    [page(5, 1, 0.1), page(10, 1)],
    [0, 0, 0],
    0.2,
  );
  expect(hit).toMatchObject({ status: "hit", rayDepth: 10 });
});

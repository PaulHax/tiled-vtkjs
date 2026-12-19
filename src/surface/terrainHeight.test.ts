import { afterEach, expect, it, vi } from "vitest";
import { sampleTerrainHeight, type TerrainSource } from "./terrainHeight";

const sample = (
  loadHeights: TerrainSource["loadHeights"],
  signal = new AbortController().signal,
  longitude = 0,
) =>
  sampleTerrainHeight(
    {
      template: "https://example.invalid/{z}/{x}/{y}",
      tileSize: 2,
      maxZoom: 0,
      minimumHeight: -100,
      maximumHeight: 100,
      finestError: 1,
      reference: { kind: "ellipsoidal" },
      encoding: "terrarium",
      loadHeights,
    },
    longitude,
    0,
    signal,
  );

it("interpolates decoded elevation and preserves missing samples", async () => {
  expect(
    await sample(async () => new Float32Array([10, 20, 30, 40])),
  ).toBeCloseTo(25);
  expect(
    await sample(async () => new Float32Array(4).fill(NaN)),
  ).toBeUndefined();
  await expect(sample(async () => new Float32Array(1))).rejects.toThrow(
    /grid size/,
  );
});
it("discards heights returned after cancellation", async () => {
  const controller = new AbortController();
  await expect(
    sample(async () => {
      controller.abort();
      return new Float32Array(4);
    }, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("preserves finite heights when the supplement fails without inventing measurements", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  const direct = async () => ({
    heights: new Float32Array([0, NaN, 20, NaN]),
    fillMissing: true as const,
  });
  expect(await sample(direct, undefined, -Math.PI / 2)).toBeCloseTo(10);
  expect(await sample(direct, undefined, Math.PI / 2)).toBeUndefined();
  await expect(sample(async () => undefined)).rejects.toThrow(/503/);
});

it("skips the supplement on a complete grid and respects cancellation during gap filling", async () => {
  const controller = new AbortController();
  vi.stubGlobal("fetch", async () => {
    controller.abort();
    throw new TypeError("canceled");
  });
  const heights = new Float32Array([0, 10, 20, 30]);
  const direct = async () => ({ heights, fillMissing: true as const });
  expect(await sample(direct, controller.signal)).toBeCloseTo(15);
  heights[0] = NaN;
  await expect(sample(direct, controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
});

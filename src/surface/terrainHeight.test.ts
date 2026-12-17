import { expect, it } from "vitest";
import { sampleTerrainHeight, type TerrainSource } from "./terrainHeight";

const sample = (
  loadHeights: TerrainSource["loadHeights"],
  signal = new AbortController().signal,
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
    0,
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

import { expect, it } from "vitest";
import { verifyPackedPackage } from "../../scripts/verifyPackage.mjs";

it("consumes the packed public API and refines two held mesh tiles under a 72 KiB shared cache", async () => {
  const result = await verifyPackedPackage();
  expect(result.browser?.waiting?.pixels.mesh).toEqual([0, 255, 0, 255]);
  expect(result.browser?.refined?.pixels.mesh).toEqual([0, 0, 255, 255]);
  expect(result.browser?.refined?.picks.mesh.status).toBe("hit");
}, 120_000);

it("refines after a transient error while the tileset is hidden", async () => {
  const result = await verifyPackedPackage({ hiddenFailure: true });
  expect(result.browser?.refined?.pixels.mesh).toEqual([0, 0, 255, 255]);
  expect(result.browser?.refined?.picks.mesh.status).toBe("hit");
}, 120_000);

it("keeps a budgeted cut while another visible root cost is unknown", async () => {
  const result = await verifyPackedPackage({ triangleBudget: true });
  const last = result.browser?.budgetHistory?.otherLast;
  const first = result.browser?.budgetHistory?.otherFirst;
  expect(last?.during.picks.mesh.status).toBe("hit");
  expect(last?.after.pixels.mesh).toEqual(first?.after.pixels.mesh);
}, 120_000);

it.each(["empty", "failed"])(
  "renders the healthy sibling when a child is %s",
  async (terminalChild) => {
    const result = await verifyPackedPackage({ terminalChild });
    expect(result.browser?.refined?.pixels.mesh).toEqual([0, 0, 255, 255]);
    expect(result.browser?.refined?.picks.mesh.status).toBe("hit");
  },
  120_000,
);

it("draws a warmed mesh immediately as an unrelated mesh leaves the view", async () => {
  const result = await verifyPackedPackage({ frustumEntry: true });
  expect(result.browser?.frustum?.before).toEqual([255, 0, 0, 255]);
  expect(result.browser?.frustum?.after).toEqual([0, 0, 255, 255]);
}, 120_000);

it.each(["prepare", "commit"])(
  "keeps rendering other members when one layer throws in %s",
  async (layerFailure) => {
    const result = await verifyPackedPackage({ layerFailure });
    const frame = result.browser?.layerFailure;
    expect(frame?.reported).toContain("fixture " + layerFailure + " failure");
    expect(frame?.rendered.pixels.point).toEqual([0, 0, 0, 255]);
    expect(frame?.rendered.pixels.mesh).toEqual([0, 255, 0, 255]);
  },
  120_000,
);

it("lights both sides of a double-sided mesh", async () => {
  const result = await verifyPackedPackage({ meshFaces: "double" });
  expect(result.browser?.faces?.front).toEqual([0, 255, 0, 255]);
  expect(result.browser?.faces?.back).toEqual([0, 255, 0, 255]);
}, 120_000);

it("keeps the authored front face of a mirrored single-sided mesh", async () => {
  const result = await verifyPackedPackage({ meshFaces: "mirrored" });
  expect(result.browser?.faces?.front).toEqual([0, 255, 0, 255]);
}, 120_000);

it("reports point page capacity exhaustion while keeping existing points visible", async () => {
  const result = await verifyPackedPackage({ pointCapacity: true });
  expect(result.browser?.capacity?.errors.join("\n")).toMatch(
    /point.*capacity/i,
  );
  expect(result.browser?.capacity?.pixels.point).toEqual([255, 0, 0, 255]);
}, 120_000);

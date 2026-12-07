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

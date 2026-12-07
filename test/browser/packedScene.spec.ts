import { expect, it } from "vitest";
import { verifyPackedPackage } from "../../scripts/verifyPackage.mjs";

it("consumes the packed public API and refines two held mesh tiles under a 72 KiB shared cache", async () => {
  const result = await verifyPackedPackage();
  expect(result.browser?.waiting.pixels.mesh).toEqual([0, 255, 0, 255]);
  expect(result.browser?.refined.pixels.mesh).toEqual([0, 0, 255, 255]);
  expect(result.browser?.refined.picks.mesh.status).toBe("hit");
}, 120_000);

it("refines after a transient error while the tileset is hidden", async () => {
  const result = await verifyPackedPackage({ hiddenFailure: true });
  expect(result.browser?.refined.pixels.mesh).toEqual([0, 0, 255, 255]);
  expect(result.browser?.refined.picks.mesh.status).toBe("hit");
}, 120_000);

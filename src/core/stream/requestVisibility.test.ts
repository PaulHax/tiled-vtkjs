import { describe, expect, it } from "vitest";
import { lookAt } from "../sceneCamera";
import { leavesViewportBeforeLoad } from "./requestVisibility";

const camera = (x: number) =>
  lookAt([x, 0, 100], [x, 0, 0], [0, 1, 0], {
    viewportCssPx: [800, 600],
    verticalFov: Math.PI / 2,
  });

describe("request visibility", () => {
  it("defers a small tile leaving the viewport before its fetch could finish", () => {
    expect(
      leavesViewportBeforeLoad(camera(0), camera(80), [-20, 0, 0], 5, 16, 200),
    ).toBe(true);
  });

  it("continues loading visible coverage when the tile is large or appears stationary", () => {
    expect(
      leavesViewportBeforeLoad(camera(0), camera(3), [0, 0, 0], 5, 16, 200),
    ).toBe(false);
    expect(
      leavesViewportBeforeLoad(camera(25), camera(25), [0, 0, 0], 5, 16, 200),
    ).toBe(false);
  });
});

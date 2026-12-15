import { describe, expect, it } from "vitest";

import { regionBounds } from "./regionBounds";

const RADIANS_PER_DEGREE = Math.PI / 180;

/** Compare coordinates within the given distance in meters. */
const near = (expectedValue: readonly number[], tolerance: number) =>
  expectedValue.map((sample) =>
    expect.closeTo(sample, -Math.log10(2 * tolerance)),
  );

const areas = [
  {
    name: "a narrow midlatitude strip",
    degrees: [-77.1, 38.8, -77.0, 38.9, -10, 300],
    center: [1114657.2186719286, -4847393.6945800455, 3979451.7625639993],
    halfAxes: [
      5043.875783558341, 0, 0, 0, 4511.441637904139, 0, 0, 0, 4420.10759438643,
    ],
  },
  {
    name: "an antimeridian crossing with negative heights",
    degrees: [179.5, -17, -179.5, -16, -430, 50],
    center: [-6116606.398531519, 7.566995918750763e-10, -1799728.7533744345],
    halfAxes: [
      16255.437309859077, 0, 0, 0, 53518.636517101826, 0, 0, 0,
      53119.27350959879,
    ],
  },
  {
    name: "the north polar cap",
    degrees: [-180, 89, 180, 90, 0, 1000],
    center: [0, 0, 6356764.970442332],
    halfAxes: [
      111705.7613966339, 0, 0, 0, 111705.7613966339, 0, 0, 0, 987.3438028565025,
    ],
  },
] as const;

describe("Earth-fixed bounding boxes", () => {
  it.each(areas)("encloses $name", ({ degrees, center, halfAxes }) => {
    const [west, south, east, north, lower, upper] = degrees;
    const rect = regionBounds([
      west * RADIANS_PER_DEGREE,
      south * RADIANS_PER_DEGREE,
      east * RADIANS_PER_DEGREE,
      north * RADIANS_PER_DEGREE,
      lower,
      upper,
    ]);
    expect(rect.center).toEqual(near(center, 1e-6));
    expect(rect.halfAxes).toEqual(near(halfAxes, 1e-6));
  });
});

import { expect, it } from "vitest";
import { inspectStyle } from "../index";

it.skipIf(process.env.TILED_VTKJS_LIVE_POSITRON !== "1")(
  "loads current OpenFreeMap Positron layers",
  async () => {
    const style = await inspectStyle(
      "https://tiles.openfreemap.org/styles/positron",
    );
    expect(style.unsupported).toEqual([]);
    expect(style.layers.length).toBeGreaterThan(0);
    expect(Object.keys(style.sources)).toEqual(["openmaptiles"]);
  },
  60_000,
);

it.skipIf(process.env.TILED_VTKJS_LIVE_CARTO !== "1")(
  "loads current CARTO Positron layers",
  async () => {
    const style = await inspectStyle(
      "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
      { allowedOrigins: ["https://tiles.basemaps.cartocdn.com"] },
    );
    expect(style.unsupported).toEqual([]);
    expect(style.layers.length).toBeGreaterThan(0);
    expect(Object.keys(style.sources)).toHaveLength(1);
  },
  60_000,
);

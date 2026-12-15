import { describe, expect, it } from "vitest";

import type { StyleSpecification } from "./style/compileStyle";
import { loadStyle } from "./style/loadStyle";
import type { VectorRenderTile } from "./renderTile";
import { createVectorImagery } from "./vectorImagery";

const mapStyle = (minzoom = 0): StyleSpecification => ({
  version: 8,
  sources: {
    tiles: {
      type: "vector",
      tiles: ["https://tiles.example/{z}/{x}/{y}.pbf"],
      minzoom,
      maxzoom: 14,
      bounds: [-10, -20, 30, 40],
    },
  },
  layers: [
    { id: "paper", type: "background", paint: { "background-color": "#fff" } },
    { id: "water", type: "fill", source: "tiles", "source-layer": "water" },
  ],
});

const paintZoom = (image: { painted: unknown }) =>
  (image.painted as VectorRenderTile).zoom;

describe("vector tile imagery", () => {
  it("uses MapLibre zoom at display size", async () => {
    const fixtureSource = createVectorImagery(await loadStyle(mapStyle()), {
      texelUnits: "css",
    });
    try {
      const mapTile = { z: 10, x: 300, y: 400 };
      const bitmap = fixtureSource.image(
        mapTile,
        {} as never,
        512 / Math.SQRT2,
      );
      expect(bitmap.size).toBe(512);
      expect(paintZoom(bitmap)).toBe(9.5);
      expect((bitmap.painted as VectorRenderTile).pixelRatio).toBeCloseTo(
        Math.SQRT2,
        12,
      );
      expect(fixtureSource.dataTile(mapTile, 512 / Math.SQRT2)).toEqual({
        z: 9,
        x: 150,
        y: 200,
      });
      // A 256 px tile covers half the usual display width.
      const under = fixtureSource.image(mapTile, {} as never, 256 / Math.SQRT2);
      expect(paintZoom(under)).toBe(8.5);
      expect((under.painted as VectorRenderTile).pixelRatio).toBeCloseTo(
        2 * Math.SQRT2,
        12,
      );
      expect(fixtureSource.dataTile(mapTile, 256 / Math.SQRT2)).toEqual({
        z: 8,
        x: 75,
        y: 100,
      });
    } finally {
      fixtureSource.dispose();
    }
  });

  it("snaps paint to quarter zooms", async () => {
    const fixtureSource = createVectorImagery(await loadStyle(mapStyle()));
    try {
      const mapTile = { z: 10, x: 300, y: 400 };
      expect(fixtureSource.paintedShown!(mapTile, 512 * 2 ** 0.3)).toBeCloseTo(
        512 * 2 ** 0.25,
        9,
      );
      expect(fixtureSource.paintedShown!(mapTile, 512 * 2 ** -0.1)).toBeCloseTo(
        512,
        9,
      );
      expect(
        paintZoom(fixtureSource.image(mapTile, {} as never, 512 * 2 ** 0.25)),
      ).toBe(10.25);
    } finally {
      fixtureSource.dispose();
    }
  });

  it("constrains data zoom to the source range", async () => {
    const fixtureSource = createVectorImagery(await loadStyle(mapStyle()));
    try {
      const cssPixels = 256 / Math.SQRT2;
      expect(
        fixtureSource.dataTile({ z: 20, x: 2 ** 19, y: 3 }, cssPixels),
      ).toEqual({
        z: 14,
        x: 2 ** 13,
        y: 0,
      });
      expect(fixtureSource.dataTile({ z: 1, x: 1, y: 1 }, cssPixels)).toEqual({
        z: 0,
        x: 0,
        y: 0,
      });
    } finally {
      fixtureSource.dispose();
    }
  });

  it("uses source coverage and zoom bounds", async () => {
    const fixtureSource = createVectorImagery(await loadStyle(mapStyle(3)), {
      maxZoom: 19,
      maximumTiles: 64,
      tileSize: 256,
    });
    try {
      expect(fixtureSource).toMatchObject({
        kind: "generated",
        source: "tiles",
        tileSize: 256,
        minZoom: 3,
        maxZoom: 19,
        maximumTiles: 64,
      });
      expect(fixtureSource.coverage!.west).toBeCloseTo(
        (-10 * Math.PI) / 180,
        12,
      );
      expect(fixtureSource.coverage!.north).toBeCloseTo(
        (40 * Math.PI) / 180,
        12,
      );
      expect(
        fixtureSource.dataTile({ z: 3, x: 1, y: 1 }, 256 / Math.SQRT2),
      ).toEqual({
        z: 3,
        x: 1,
        y: 1,
      });
    } finally {
      fixtureSource.dispose();
    }
  });

  it("draws styles without sources from one empty tile", async () => {
    const fixtureSource = createVectorImagery(
      await loadStyle({
        version: 8,
        sources: {},
        layers: [
          {
            id: "paper",
            type: "background",
            paint: { "background-color": "#fff" },
          },
        ],
      }),
    );
    try {
      expect(fixtureSource.source).toBeUndefined();
      expect(fixtureSource.dataTile({ z: 12, x: 5, y: 9 }, 362)).toEqual({
        z: 0,
        x: 0,
        y: 0,
      });
      const observed = await fixtureSource
        .request({ z: 0, x: 0, y: 0 })
        .run(new AbortController().signal, () => {});
      expect("value" in observed && observed.value.fills).toEqual([]);
    } finally {
      fixtureSource.dispose();
    }
  });
});

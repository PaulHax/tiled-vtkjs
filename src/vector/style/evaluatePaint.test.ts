import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Color,
  latest,
  normalizePropertyExpression,
  type StylePropertySpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { compileStyleLayers, type StyleSpecification } from "./compileStyle";
import {
  clearColor,
  evaluateOutlinePaint,
  evaluatePaint,
  hasFillOutline,
  layerVisibleAt,
} from "./evaluatePaint";

const positronMap = JSON.parse(
  readFileSync(resolve("test/fixtures/vector/style/positron.json"), "utf8"),
) as StyleSpecification;
const { layers: mapLayers } = compileStyleLayers(positronMap);
const mapLayer = (identifier: string) =>
  mapLayers.find((item) => item.id === identifier)!;
const layerSpec = (type: string, name: string) =>
  (
    latest as unknown as Record<
      string,
      Record<string, StylePropertySpecification>
    >
  )["paint_" + type]![name]!;

const baseline = (
  identifier: string,
  fieldName: string,
  zoomLevel: number,
): unknown => {
  const definition = positronMap.layers.find((item) => item.id === identifier)!;
  const type = definition.type;
  const authored = (definition as { paint?: Record<string, unknown> }).paint?.[
    fieldName
  ];
  const property = layerSpec(type, fieldName);
  return normalizePropertyExpression(
    (authored ?? property.default) as never,
    "reference",
    property,
  ).evaluate({ zoom: zoomLevel }, { type: 0, properties: {} });
};

const premultipliedTimes = (shade: Color, alpha: number) => [
  shade.r * alpha,
  shade.g * alpha,
  shade.b * alpha,
  shade.a * alpha,
];

describe("evaluatePaint", () => {
  it("agrees with style-spec at each tested zoom", () => {
    const table: [string, number][] = [
      ["landcover_glacier", 0],
      ["landcover_glacier", 4.5],
      ["landuse_residential", 8.5],
      ["landcover_wood", 10.25],
      ["aeroway_area", 12.5],
      ["highway_minor", 14.5],
      ["highway_minor", 9],
      ["bridge_motorway", 10],
      ["highway_path", 15.5],
      ["boundary_state", 7.75],
      ["railway_dashline", 16],
    ];
    for (const [identifier, zoomLevel] of table) {
      const compiled = mapLayer(identifier);
      const paintSpec = evaluatePaint(compiled, zoomLevel)!;
      const category = compiled.type;
      const color = baseline(
        identifier,
        category + "-color",
        zoomLevel,
      ) as Color;
      const opacity = baseline(
        identifier,
        category + "-opacity",
        zoomLevel,
      ) as number;
      expect(paintSpec.color, identifier + " at " + zoomLevel).toEqual(
        premultipliedTimes(color, opacity),
      );
      if (category === "line")
        expect(paintSpec.width, identifier + " at " + zoomLevel).toBe(
          baseline(identifier, "line-width", zoomLevel),
        );
    }
  });

  it("interpolates with a fractional exponential base", () => {
    const t = (0.6 ** 0.5 - 1) / (0.6 - 1);
    const alpha = 0.9 + (0.5 - 0.9) * t;
    const residential = evaluatePaint(mapLayer("landuse_residential"), 8.5)!;
    expect(residential.color[3]).toBeCloseTo(alpha, 12);
    const interpolation = (1.4 ** 1.5 - 1) / (1.4 ** 7 - 1);
    expect(evaluatePaint(mapLayer("highway_minor"), 14.5)!.width).toBeCloseTo(
      1.6 + (22 - 1.6) * interpolation,
      12,
    );
    expect(evaluatePaint(mapLayer("landcover_wood"), 10)!.color[3]).toBeCloseTo(
      0.9 * 0.5,
      12,
    );
  });

  it("reads every fixture color syntax", () => {
    expect(evaluatePaint(mapLayer("building"), 14)!.color).toEqual([
      0xee / 255,
      0xaa / 255,
      0xee / 255,
      1,
    ]);
    expect(evaluatePaint(mapLayer("landuse_residential"), 10)!.color).toEqual(
      premultipliedTimes(new Color(0xe7 / 255, 0xe7 / 255, 0xe1 / 255), 0.5),
    );
    const area = evaluatePaint(mapLayer("aeroway_area"), 14)!.color;
    expect(area[3]).toBeCloseTo(0.6, 12);
    expect(area[0]).toBeCloseTo(0.88 * 0.6, 12);
  });

  it("measures dash lengths in stroke widths and detects solid lines", () => {
    expect(evaluatePaint(mapLayer("ferry"), 12)).toMatchObject({
      dash: [],
      dashTotal: 0,
    });
    expect(evaluatePaint(mapLayer("highway_major_casing"), 13)).toMatchObject({
      dash: [],
      dashTotal: 0,
    });
    expect(evaluatePaint(mapLayer("railway_dashline"), 14)).toMatchObject({
      dash: [3, 3],
      dashTotal: 6,
    });
    expect(evaluatePaint(mapLayer("boundary_state"), 14)).toMatchObject({
      dash: [1, 2],
      dashTotal: 3,
    });
    expect(evaluatePaint(mapLayer("highway_minor"), 14)).toMatchObject({
      dash: [],
    });
  });

  it("limits painting to the layer zoom range", () => {
    const casing = mapLayer("highway_major_casing");
    expect(layerVisibleAt(casing, 12.1)).toBe(false);
    expect(layerVisibleAt(casing, 12.2)).toBe(true);
    expect(evaluatePaint(casing, 12.1)).toBeUndefined();
    const glacier = mapLayer("landcover_glacier");
    expect(evaluatePaint(glacier, 7.99)).toBeDefined();
    expect(evaluatePaint(glacier, 8)).toBeUndefined();
    expect(evaluatePaint(mapLayer("label_city"), 10)).toBeUndefined();
  });

  it("inherits fill color for single-pixel outlines", () => {
    expect(hasFillOutline(mapLayer("building"))).toBe(true);
    expect(hasFillOutline(mapLayer("water"))).toBe(true);
    expect(evaluateOutlinePaint(mapLayer("water"), 14)).toEqual({
      color: [188 / 255, 198 / 255, 204 / 255, 1],
      width: 1,
      dash: [],
      dashTotal: 0,
      translate: [0, 0],
    });
    const plain = compileStyleLayers({
      ...positronMap,
      layers: [
        {
          id: "plain",
          type: "fill",
          source: "openmaptiles",
          "source-layer": "water",
          paint: { "fill-antialias": false, "fill-outline-color": "#000" },
        },
      ],
    }).layers[0]!;
    expect(hasFillOutline(plain)).toBe(false);
    expect(evaluateOutlinePaint(plain, 14)).toBeUndefined();
    expect(evaluateOutlinePaint(mapLayer("building"), 14)).toEqual({
      color: [214 / 255, 214 / 255, 212 / 255, 1],
      width: 1,
      dash: [],
      dashTotal: 0,
      translate: [0, 0],
    });
  });

  it("clears to the first background color", () => {
    expect(clearColor({ layers: mapLayers }, 3)).toEqual([
      240 / 255,
      241 / 255,
      238 / 255,
      1,
    ]);
    expect(clearColor({ layers: mapLayers.slice(1) }, 3)).toEqual([0, 0, 0, 0]);
  });
});

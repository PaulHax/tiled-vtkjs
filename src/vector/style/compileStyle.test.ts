import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeVectorTile,
  featureProperties,
  type GeometryType,
} from "../mvt/vectorTile";
import {
  compileStyleLayers,
  type CompiledLayer,
  type StyleSpecification,
} from "./compileStyle";

const FIXTURE_ROOT = resolve("test/fixtures/vector");
const positronMap = JSON.parse(
  readFileSync(resolve(FIXTURE_ROOT, "style/positron.json"), "utf8"),
) as StyleSpecification;
const { layers: mapLayers, unsupported } = compileStyleLayers(positronMap);
const layerById = new Map(mapLayers.map((layer) => [layer.id, layer]));
const mapLayer = (id: string): CompiledLayer => layerById.get(id)!;

const chosen = (
  compiledLayers: CompiledLayer,
  tileName: string,
  zoomLevel: number,
): number => {
  const mapTile = decodeVectorTile(
    readFileSync(resolve(FIXTURE_ROOT, tileName)),
  );
  const fixtureSource = mapTile.layers.get(compiledLayers.sourceLayer ?? "");
  if (!fixtureSource) return 0;
  let total = 0;
  for (let mapFeature = 0; mapFeature < fixtureSource.length; mapFeature++)
    if (
      compiledLayers.filter(zoomLevel, {
        type: fixtureSource.types[mapFeature] as GeometryType,
        properties: featureProperties(fixtureSource, mapFeature),
      })
    )
      total++;
  return total;
};

describe("compileStyleLayers", () => {
  it("compiles all Positron layers", () => {
    expect(unsupported).toEqual([]);
    expect(mapLayers.map(({ id: identifier }) => identifier)).toEqual(
      positronMap.layers.map(({ id: identifier }) => identifier),
    );
    expect(mapLayer("highway_major_casing")).toMatchObject({
      type: "line",
      styleIndex: 15,
      source: "openmaptiles",
      sourceLayer: "transportation",
      minzoom: 12.2,
      maxzoom: 24,
    });
  });

  it("selects the expected features at z14", () => {
    const expectedValue: Record<string, number> = {
      park: 1,
      water: 3,
      landcover_glacier: 1,
      landuse_residential: 1,
      landcover_wood: 1,
      aeroway_area: 2,
      building: 5,
      waterway: 2,
      tunnel_secondary_casing: 1,
      aeroway_runway: 1,
      aeroway_taxiway: 1,
      ferry: 1,
      highway_path: 1,
      highway_minor: 2,
      highway_major_casing: 3,
      highway_major_inner: 3,
      bridge_motorway: 1,
      railway: 1,
      railway_dashline: 1,
      boundary_state: 1,
      boundary_country: 1,
      waterway_line_label: 2,
      water_name_point_label: 1,
      highway_name_major: 1,
      highway_name_path: 0,
      highway_shield: 0,
      highway_shield_us: 2,
      airport: 1,
      label_other: 1,
      label_village: 1,
      label_city: 1,
    };
    const totals = Object.fromEntries(
      mapLayers
        .filter(({ type: kind }) => kind !== "background")
        .map((compiled) => [compiled.id, chosen(compiled, "omt-z14.mvt", 14)]),
    );
    expect(totals).toEqual(expectedValue);
  });

  it("shares geometry only across equivalent layout and filters", () => {
    expect(mapLayer("railway_dashline").geometryLayer).toBe(
      mapLayers.indexOf(mapLayer("railway")),
    );
    expect(mapLayer("railway").geometryLayer).toBe(
      mapLayers.indexOf(mapLayer("railway")),
    );
    expect(mapLayer("highway_major_inner").geometryLayer).toBe(
      mapLayers.indexOf(mapLayer("highway_major_inner")),
    );
    const grouped = mapLayers.filter(
      (compiled, layerIndex) => compiled.geometryLayer !== layerIndex,
    );
    expect(grouped.map(({ id: identifier }) => identifier)).toEqual([
      "railway_dashline",
    ]);
  });

  it("finds properties needed by symbols", () => {
    const layerNames = ["name", "name:latin", "name:nonlatin", "name_en"];
    expect(mapLayer("label_city").referencedProperties).toEqual(layerNames);
    expect(mapLayer("airport").referencedProperties).toEqual(layerNames);
    expect(mapLayer("highway_shield").referencedProperties).toEqual([
      "ref",
      "ref_length",
    ]);
    expect(mapLayer("highway_shield_us").referencedProperties).toEqual([
      "network",
      "ref",
      "ref_length",
    ]);
    expect(mapLayer("water").referencedProperties).toEqual([]);
  });

  it("collects legacy and token references and keeps all keys for dynamic access", () => {
    const compiledLayers = compileStyleLayers({
      version: 8,
      sources: {
        tiles: { type: "vector", tiles: ["https://a.example/{z}/{x}/{y}"] },
      },
      layers: [
        {
          id: "tokens",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: {
            "text-field": "{name} ({ref})",
            "text-size": {
              property: "rank",
              stops: [
                [1, 10],
                [5, 14],
              ],
            },
          },
        },
        {
          id: "computed",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: { "text-field": ["get", ["concat", "name:", "en"]] },
        },
        {
          id: "computed-object-key",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: {
            "icon-image": [
              "get",
              ["to-string", ["get", "kind"]],
              ["literal", { city: "star" }],
            ],
          },
        },
        {
          id: "object-get",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: {
            "text-field": ["get", "label", ["literal", { label: "fixed" }]],
          },
        },
      ],
    } as unknown as StyleSpecification);
    expect(compiledLayers.unsupported).toEqual([]);
    expect(
      compiledLayers.layers.map((item) => item.referencedProperties),
    ).toEqual([["name", "rank", "ref"], "all", ["kind"], []]);
  });

  it("allows feature-dependent joins and warns on other dynamic line settings", () => {
    const { unsupported: unsupportedFeatures } = compileStyleLayers({
      version: 8,
      sources: {
        tiles: { type: "vector", tiles: ["https://a.example/{z}/{x}/{y}"] },
      },
      layers: [
        {
          id: "roads",
          type: "line",
          source: "tiles",
          "source-layer": "transportation",
          layout: {
            "line-join": ["match", ["get", "class"], "path", "round", "miter"],
            "line-cap": ["match", ["get", "class"], "path", "round", "butt"],
          },
        },
      ],
    } as unknown as StyleSpecification);
    expect(unsupportedFeatures.map(({ path: filePath }) => filePath)).toEqual([
      "layers[0].layout.line-cap",
    ]);
  });

  it("evaluates legacy and zoom filters", () => {
    const { layers: compiledLayers } = compileStyleLayers({
      version: 8,
      sources: {
        tiles: { type: "vector", tiles: ["https://a.example/{z}/{x}/{y}"] },
      },
      layers: [
        {
          id: "legacy",
          type: "fill",
          source: "tiles",
          "source-layer": "water",
          filter: [
            "all",
            ["==", "$type", "Polygon"],
            ["in", "class", "lake", "ocean"],
          ],
        },
        {
          id: "zoomed",
          type: "line",
          source: "tiles",
          "source-layer": "road",
          filter: [">=", ["zoom"], ["get", "minzoom"]],
        },
      ],
    } as unknown as StyleSpecification);
    const [legacy, zoomed] = compiledLayers as [CompiledLayer, CompiledLayer];
    expect(legacy.filter(10, { type: 3, properties: { class: "lake" } })).toBe(
      true,
    );
    expect(legacy.filter(10, { type: 2, properties: { class: "lake" } })).toBe(
      false,
    );
    expect(legacy.filter(10, { type: 3, properties: { class: "river" } })).toBe(
      false,
    );
    expect(zoomed.filter(9, { type: 2, properties: { minzoom: 10 } })).toBe(
      false,
    );
    expect(zoomed.filter(10, { type: 2, properties: { minzoom: 10 } })).toBe(
      true,
    );
  });

  it("omits invisible or unsupported layers", () => {
    const compiledLayers = compileStyleLayers({
      version: 8,
      sources: {
        tiles: { type: "vector", tiles: ["https://a.example/{z}/{x}/{y}"] },
        archive: {
          type: "vector",
          url: "pmtiles://https://a.example/world.pmtiles",
        },
      },
      layers: [
        {
          id: "hidden",
          type: "fill",
          source: "tiles",
          "source-layer": "water",
          layout: { visibility: "none" },
        },
        {
          id: "archive",
          type: "fill",
          source: "archive",
          "source-layer": "water",
        },
        { id: "shown", type: "fill", source: "tiles", "source-layer": "water" },
      ],
    } as unknown as StyleSpecification);
    expect(
      compiledLayers.layers.map(
        ({ id: identifier, styleIndex, geometryLayer }) => [
          identifier,
          styleIndex,
          geometryLayer,
        ],
      ),
    ).toEqual([["shown", 2, 0]]);
    expect(compiledLayers.unsupported).toEqual([
      {
        path: "sources.archive",
        reason: "use HTTP(S) for vector sources",
      },
    ]);
  });
});

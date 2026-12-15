import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { TileResponseError } from "../../core/tileResponse";
import { dataTileAt, styleZoomAt } from "../renderTile";
import {
  compileStyleLayers,
  type CompiledLayer,
  type StyleSpecification,
} from "../style/compileStyle";
import { layerVisibleAt } from "../style/evaluatePaint";
import {
  buildVectorTileData,
  inflateVectorTile,
  layerNeededAt,
} from "./buildVectorTile";
import {
  vectorTileDataBytes,
  vectorTileDataTransfer,
  type SymbolFeature,
  type VectorTileData,
} from "./vectorTileData";
import { fetchVectorTile, vectorTileUrl } from "./vectorTileRequest";

const FIXTURE_ROOT = resolve("test/fixtures/vector");
const mapStyle = JSON.parse(
  readFileSync(resolve(FIXTURE_ROOT, "style/positron.json"), "utf8"),
) as StyleSpecification;
const { layers: mapLayers } = compileStyleLayers(mapStyle);
const indexOf = (identifier: string) =>
  mapLayers.findIndex((mapLayer) => mapLayer.id === identifier);
const tileZ14 = new Uint8Array(
  readFileSync(resolve(FIXTURE_ROOT, "omt-z14.mvt")),
);
const config = {
  layers: mapLayers,
  source: "openmaptiles",
  sourceZoom: { minzoom: 0, maxzoom: 14 },
  tile: { z: 14, x: 2621, y: 6331 },
};

const namedFeatures = (ranges: VectorTileData["fills"]) =>
  ranges.map(({ layer: mapLayer }) => mapLayers[mapLayer]!.id);

describe("buildVectorTileData", () => {
  const testData = buildVectorTileData(tileZ14, config);

  it("draws selected fills and strokes in layer order", () => {
    expect(namedFeatures(testData.fills)).toEqual([
      "park",
      "water",
      "landuse_residential",
      "landcover_wood",
      "aeroway_area",
      "building",
    ]);
    expect(namedFeatures(testData.lines)).toEqual([
      "park",
      "water",
      "landuse_residential",
      "landcover_wood",
      "aeroway_area",
      "building",
      "waterway",
      "tunnel_secondary_casing",
      "aeroway_runway",
      "aeroway_taxiway",
      "ferry",
      "highway_path",
      "highway_minor",
      "highway_major_casing",
      "highway_major_inner",
      "bridge_motorway",
      "railway",
      "railway_dashline",
      "boundary_state",
      "boundary_country",
    ]);
    expect(testData.tile).toEqual(config.tile);
  });

  it("shares geometry across matching layouts and filters", () => {
    const interval = (identifier: string) => {
      const { firstIndex, indexCount } = testData.lines.find(
        ({ layer: mapLayer }) => mapLayer === indexOf(identifier),
      )!;
      return [firstIndex, indexCount];
    };
    expect(interval("railway_dashline")).toEqual(interval("railway"));
    expect(interval("highway_major_inner")).not.toEqual(
      interval("highway_major_casing"),
    );
  });

  it("keeps ranges separate and indices in bounds", () => {
    const fillVertices = testData.fillVertices.length / 2;
    const lineVertices = testData.lineVertices.byteLength / 12;
    expect(
      testData.fillIndices.every((itemIndex) => itemIndex < fillVertices),
    ).toBe(true);
    expect(
      testData.lineIndices.every((itemIndex) => itemIndex < lineVertices),
    ).toBe(true);
    for (const [intervals, indexData] of [
      [testData.fills, testData.fillIndices],
      [testData.lines, testData.lineIndices],
    ] as const) {
      for (const { firstIndex, indexCount } of intervals) {
        expect(indexCount % 3).toBe(0);
        expect(indexCount).toBeGreaterThan(0);
        expect(firstIndex + indexCount).toBeLessThanOrEqual(indexData.length);
      }
      const unique = [
        ...new Map(
          intervals.map((interval) => [interval.firstIndex, interval]),
        ).values(),
      ].sort((first, second) => first.firstIndex - second.firstIndex);
      unique.reduce((stop, { firstIndex, indexCount }) => {
        expect(firstIndex).toBeGreaterThanOrEqual(stop);
        return firstIndex + indexCount;
      }, 0);
    }
  });

  it("allows independent array transfers", () => {
    const bufferList = vectorTileDataTransfer(testData);
    expect(bufferList.length).toBe(6 + testData.glyphs.length);
    expect(new Set(bufferList).size).toBe(bufferList.length);
    for (const items of [
      testData.symbolCoordinates,
      testData.symbolParts,
      ...testData.glyphs.map(({ codePoints: charCodes }) => charCodes),
    ]) {
      expect(items.byteOffset).toBe(0);
      expect(items.buffer.byteLength).toBe(items.byteLength);
    }
    expect(testData.fillVertices.byteOffset).toBe(0);
    expect(testData.fillVertices.buffer.byteLength).toBe(
      testData.fillVertices.byteLength,
    );
    const buffered = bufferList.reduce(
      (total, storage) => total + storage.byteLength,
      0,
    );
    const labelText = testData.symbols.reduce(
      (total, { text: content, fontStack: fontFamily }) =>
        total + 2 * ((content?.length ?? 0) + (fontFamily?.length ?? 0)),
      0,
    );
    expect(vectorTileDataBytes(testData)).toBeGreaterThan(buffered + labelText);
  });

  it("shares fill geometry across layers with different outline settings", () => {
    const { layers } = compileStyleLayers({
      ...mapStyle,
      layers: [false, true].map((antialias) => ({
        id: String(antialias),
        type: "fill" as const,
        source: "openmaptiles",
        "source-layer": "water",
        paint: { "fill-antialias": antialias },
      })),
    });
    const tile = buildVectorTileData(tileZ14, { ...config, layers });
    expect(tile.fills).toEqual(
      [0, 1].map((layer) => ({
        layer,
        firstIndex: 0,
        indexCount: tile.fillIndices.length,
      })),
    );
    expect(tile.lines).toEqual([
      { layer: 1, firstIndex: 0, indexCount: tile.lineIndices.length },
    ]);
    expect(tile.lineIndices.length).toBeGreaterThan(0);
  });

  it("reproduces the binary snapshot", () => {
    const hash = (storage: ArrayBufferLike) =>
      createHash("sha256")
        .update(new Uint8Array(storage))
        .digest("hex")
        .slice(0, 16);
    expect({
      fillVertices: hash(testData.fillVertices.buffer),
      fillIndices: hash(testData.fillIndices.buffer),
      lineVertices: hash(testData.lineVertices),
      lineIndices: hash(testData.lineIndices.buffer),
    }).toMatchInlineSnapshot(`
      {
        "fillIndices": "822e2092f9526aa7",
        "fillVertices": "d307881e24691b1a",
        "lineIndices": "ed9b062234c77612",
        "lineVertices": "73763b0096c97c36",
      }
    `);
  });

  it("omits layers that expire by the data zoom", () => {
    const drawEnd = (maxzoom: number) => {
      const { layers: water } = compileStyleLayers({
        ...mapStyle,
        layers: mapStyle.layers
          .filter(({ id: identifier }) => identifier === "water")
          .map((mapLayer) => ({ ...mapLayer, maxzoom })),
      });
      return buildVectorTileData(tileZ14, { ...config, layers: water }).fills
        .length;
    };
    expect(drawEnd(24)).toBe(1);
    expect(drawEnd(14.25)).toBe(1);
    expect(drawEnd(14)).toBe(0);
  });

  it("reads empty tile responses", () => {
    const empty = buildVectorTileData(new Uint8Array(0), config);
    expect(empty.fills).toEqual([]);
    expect(empty.lines).toEqual([]);
    expect(empty.symbols).toEqual([]);
    expect(empty.glyphs).toEqual([]);
    expect(vectorTileDataBytes(empty)).toBe(0);
  });
});

describe("worker label data", () => {
  const testData = buildVectorTileData(tileZ14, config);
  const points = (mapFeature: SymbolFeature) =>
    Array.from({ length: mapFeature.pointCount }, (_, itemIndex) => [
      testData.symbolCoordinates[2 * (mapFeature.pointFirst + itemIndex)]!,
      testData.symbolCoordinates[2 * (mapFeature.pointFirst + itemIndex) + 1]!,
    ]);
  const pieces = (mapFeature: SymbolFeature) =>
    Array.from({ length: mapFeature.partCount }, (_, piece) => {
      const firstItem = testData.symbolParts[mapFeature.firstPart + piece]!;
      const stop = testData.symbolParts[mapFeature.firstPart + piece + 1]!;
      return Array.from({ length: stop - firstItem }, (_, itemIndex) => [
        testData.symbolCoordinates[2 * (firstItem + itemIndex)]!,
        testData.symbolCoordinates[2 * (firstItem + itemIndex) + 1]!,
      ]);
    });

  it("applies each layer's label transform", () => {
    expect(
      testData.symbols.map((mapFeature) => [
        mapLayers[mapFeature.layer]!.id,
        mapFeature.type,
        mapFeature.text,
        mapFeature.fontStack,
      ]),
    ).toEqual([
      [
        "waterway_line_label",
        "line",
        "Synthetic River Синтетическая река",
        "Synthetic Sans Italic",
      ],
      [
        "water_name_point_label",
        "point",
        "Lake Fairwater",
        "Synthetic Sans Italic",
      ],
      [
        "highway_name_major",
        "line",
        "Main Street Главная улица",
        "Synthetic Sans Regular",
      ],
      ["highway_shield_us", "line", "5", "Synthetic Sans Bold"],
      ["highway_shield_us", "line", "OR 99", "Synthetic Sans Bold"],
      ["airport", "point", "Springfield Airfield", "Synthetic Sans Regular"],
      ["label_other", "point", "SOUTH WILLOWBANK", "Synthetic Sans Italic"],
      ["label_village", "point", "Shelbyville", "Synthetic Sans Regular"],
      ["label_city", "point", "SPRINGFIELD\nСПРИНГФИЛД", "Synthetic Sans Bold"],
    ]);
  });

  it("retains only referenced properties", () => {
    const shield = testData.symbols.find(
      ({ text: content }) => content === "OR 99",
    )!;
    expect(shield.properties).toEqual({
      network: "us-state",
      ref: "OR 99",
      ref_length: 5,
    });
    expect(shield.id).toBe(10002);
  });

  it("stores point anchors apart from clipped lines", () => {
    const lake = testData.symbols.find(
      ({ text: content }) => content === "Lake Fairwater",
    )!;
    expect(points(lake)).toEqual([[6000, 1200]]);
    expect(lake.partCount).toBe(0);
    const river = testData.symbols.find(
      ({ layer: mapLayer }) =>
        mapLayers[mapLayer]!.id === "waterway_line_label",
    )!;
    expect(river.pointCount).toBe(0);
    expect(pieces(river)).toEqual([
      [
        [2800, 4800],
        [4000, 5200],
        [5200, 5000],
        [6400, 5800],
        [8192, 5987],
      ],
    ]);
    // Zoom-dependent shields require both point and line geometry.
    const shield = testData.symbols.find(
      ({ text: content }) => content === "5",
    )!;
    expect(points(shield)).toEqual([[2000, 5500]]);
    expect(pieces(shield)).toEqual([
      [
        [2000, 5500],
        [5000, 4400],
        [8000, 4200],
      ],
    ]);
  });

  it("keeps coordinates within the tile", () => {
    for (
      let itemIndex = 0;
      itemIndex < testData.symbolCoordinates.length;
      itemIndex++
    ) {
      expect(testData.symbolCoordinates[itemIndex]).toBeGreaterThanOrEqual(0);
      expect(testData.symbolCoordinates[itemIndex]).toBeLessThanOrEqual(8192);
    }
  });

  it("collects code points per font stack", () => {
    const required = Object.fromEntries(
      testData.glyphs.map(
        ({ fontStack: fontFamily, codePoints: charCodes }) => [
          fontFamily,
          String.fromCodePoint(...charCodes),
        ],
      ),
    );
    const expectedValue = (stack: string) =>
      [
        ...new Set(
          testData.symbols
            .filter(({ fontStack: fontFamily }) => fontFamily === stack)
            .flatMap(({ text: content }) => [...content!]),
        ),
      ]
        .sort((first, second) => first.codePointAt(0)! - second.codePointAt(0)!)
        .join("");
    expect(Object.keys(required)).toEqual([
      "Synthetic Sans Bold",
      "Synthetic Sans Italic",
      "Synthetic Sans Regular",
    ]);
    for (const stack of Object.keys(required))
      expect(required[stack]).toBe(expectedValue(stack));
  });

  it("drops anchors owned by adjacent tiles", () => {
    const { layers: withAll } = compileStyleLayers({
      ...mapStyle,
      layers: [
        ...mapStyle.layers,
        {
          id: "every_place",
          type: "symbol",
          source: "openmaptiles",
          "source-layer": "place",
          layout: {
            "text-field": ["get", "name"],
            "text-font": ["Synthetic Sans Regular"],
          },
        },
      ],
    });
    const placed = buildVectorTileData(tileZ14, {
      ...config,
      layers: withAll,
    });
    expect(
      placed.symbols
        .filter(
          ({ layer: mapLayer }) => withAll[mapLayer]!.id === "every_place",
        )
        .map(({ text: content }) => content),
    ).toEqual(["Springfield\nСпрингфилд", "Shelbyville", "South Willowbank"]);
  });

  it("resolves text at the source tile zoom", () => {
    const { layers: stepped } = compileStyleLayers({
      ...mapStyle,
      layers: [
        {
          id: "places",
          type: "symbol",
          source: "openmaptiles",
          "source-layer": "place",
          layout: {
            "text-field": [
              "step",
              ["zoom"],
              ["get", "name"],
              14,
              ["concat", ["get", "name"], " (14)"],
            ],
            "text-font": ["Synthetic Sans Regular"],
          },
        },
      ],
    });
    const texts = (mapTile: { z: number; x: number; y: number }) =>
      buildVectorTileData(tileZ14, {
        ...config,
        layers: stepped,
        tile: mapTile,
      }).symbols.map(({ text: content }) => content);
    expect(texts({ z: 14, x: 2621, y: 6331 })).toEqual([
      "Springfield\nСпрингфилд (14)",
      "Shelbyville (14)",
      "South Willowbank (14)",
    ]);
    expect(texts({ z: 13, x: 1310, y: 3165 })).toEqual([
      "Springfield\nСпрингфилд",
      "Shelbyville",
      "South Willowbank",
    ]);
  });

  it("retains computed icon names across workers", () => {
    const { layers } = compileStyleLayers({
      ...mapStyle,
      layers: [
        {
          id: "places",
          type: "symbol",
          source: "openmaptiles",
          "source-layer": "place",
          layout: {
            "icon-image": [
              "get",
              ["to-string", ["get", "class"]],
              [
                "literal",
                {
                  city: "star",
                  village: "square",
                  suburb: "circle",
                },
              ],
            ],
          },
        },
      ],
    } as StyleSpecification);
    const tile = buildVectorTileData(tileZ14, { ...config, layers });
    const copy = structuredClone(tile, {
      transfer: vectorTileDataTransfer(tile),
    });
    const icon = layers[0]!.layout["icon-image"]!;
    expect(
      copy.symbols.map(({ properties }) =>
        String(icon.evaluate({ zoom: 14 }, { type: 1, properties })),
      ),
    ).toEqual(["star", "square", "circle"]);
  });

  it("substitutes properties into labels", () => {
    const labelOf = (textField: unknown) => {
      const { layers: tokened } = compileStyleLayers({
        ...mapStyle,
        layers: [
          {
            id: "places",
            type: "symbol",
            source: "openmaptiles",
            "source-layer": "place",
            layout: {
              "text-field": textField,
              "text-font": ["Synthetic Sans Regular"],
            },
          },
        ],
      } as StyleSpecification);
      return buildVectorTileData(tileZ14, {
        ...config,
        layers: tokened,
      }).symbols.map(({ text: content, properties }) => [content, properties]);
    };
    expect(labelOf("{class}: {name:latin}{missing}")).toEqual([
      ["city: Springfield", { class: "city", "name:latin": "Springfield" }],
      [
        "village: Shelbyville",
        { class: "village", "name:latin": "Shelbyville" },
      ],
      [
        "suburb: South Willowbank",
        { class: "suburb", "name:latin": "South Willowbank" },
      ],
    ]);
    expect(
      labelOf({
        stops: [
          [0, "{class}"],
          [14, "{name:latin} {rank}"],
        ],
      }).map(([content]) => content),
    ).toEqual(["Springfield 4", "Shelbyville 12", "South Willowbank 15"]);
    // Nested expression strings bypass token expansion.
    expect(labelOf(["concat", "{class}"]).map(([text]) => text)).toEqual([
      "{class}",
      "{class}",
      "{class}",
    ]);
  });

  it("gives labels one level of zoom tolerance", () => {
    const labelEnd = (maxzoom: number) => {
      const { layers: placeLayers } = compileStyleLayers({
        ...mapStyle,
        layers: [
          {
            id: "places",
            type: "symbol",
            source: "openmaptiles",
            "source-layer": "place",
            maxzoom,
            layout: {
              "text-field": ["get", "name"],
              "text-font": ["Synthetic Sans Regular"],
            },
          },
        ],
      });
      return buildVectorTileData(tileZ14, { ...config, layers: placeLayers })
        .symbols.length;
    };
    expect(labelEnd(24)).toBe(3);
    expect(labelEnd(13.5)).toBe(3);
    expect(labelEnd(13)).toBe(0);
  });

  it("keeps layers that appear during overzoom", () => {
    const { layers: deep } = compileStyleLayers({
      ...mapStyle,
      layers: mapStyle.layers
        .filter(({ id: identifier }) => identifier === "water")
        .map((mapLayer) => ({ ...mapLayer, minzoom: 16 })),
    });
    expect(
      buildVectorTileData(tileZ14, {
        ...config,
        sourceZoom: { minzoom: 0, maxzoom: 16 },
        layers: deep,
      }).fills,
    ).toHaveLength(1);
  });
});

describe("layerNeededAt", () => {
  const fixtureSource = { minzoom: 2, maxzoom: 14 };
  it("keeps layers needed at draw time", () => {
    for (const tileZ of [1, 2, 5, 12, 13, 14, 16])
      for (const visibleFrame of [128, 300, 512, 700, 1024, 1500, 2048, 4096]) {
        const mapTile = { z: tileZ, x: 0, y: 0 };
        const zoomLevel = styleZoomAt(tileZ, visibleFrame);
        const testData = dataTileAt(mapTile, zoomLevel, fixtureSource);
        for (const minzoom of [
          0,
          1,
          2,
          tileZ - 1,
          tileZ,
          tileZ + 0.5,
          tileZ + 1,
          tileZ + 2,
          tileZ + 3,
        ])
          for (const maxzoom of [tileZ, tileZ + 1, tileZ + 2, 24]) {
            const mapLayer = { minzoom, maxzoom };
            if (layerVisibleAt(mapLayer as CompiledLayer, zoomLevel))
              expect(
                layerNeededAt(mapLayer, testData.z, fixtureSource),
                JSON.stringify({
                  tile: mapTile,
                  shown: visibleFrame,
                  layer: mapLayer,
                }),
              ).toBe(true);
          }
      }
  });

  it("drops layers past their zoom limit", () => {
    expect(layerNeededAt({ maxzoom: 8 }, 8, fixtureSource)).toBe(false);
    expect(layerNeededAt({ maxzoom: 8.5 }, 8, fixtureSource)).toBe(true);
    // Underzoom uses the coarsest source tile.
    expect(layerNeededAt({ maxzoom: 1 }, 2, fixtureSource)).toBe(true);
  });
});

describe("inflateVectorTile", () => {
  it("inflates gzip and passes raw tiles through", async () => {
    const compressed = new Uint8Array(gzipSync(tileZ14));
    expect(await inflateVectorTile(compressed)).toEqual(tileZ14);
    expect(await inflateVectorTile(tileZ14)).toBe(tileZ14);
  });
});

describe("vectorTileUrl", () => {
  it("substitutes coordinates and reverses TMS rows", () => {
    const mapTile = { z: 3, x: 5, y: 1 };
    expect(
      vectorTileUrl(
        { tiles: ["https://a/{z}/{x}/{y}.pbf"], scheme: "xyz" },
        mapTile,
      ),
    ).toBe("https://a/3/5/1.pbf");
    expect(
      vectorTileUrl(
        { tiles: ["https://a/{z}/{x}/{y}.pbf"], scheme: "tms" },
        mapTile,
      ),
    ).toBe("https://a/3/5/6.pbf");
    expect(
      vectorTileUrl(
        {
          tiles: ["https://a/{z}/{x}/{y}", "https://b/{z}/{x}/{y}"],
          scheme: "xyz",
        },
        mapTile,
      ),
    ).toBe("https://a/3/5/1");
  });
});

describe("fetchVectorTile", () => {
  it("treats 204 and 404 as empty and reports other failures", async () => {
    const httpServer = createServer((pendingRequest, reply) => {
      const status = Number(pendingRequest.url!.slice(1));
      reply.writeHead(status);
      reply.end(status === 200 ? "body" : undefined);
    });
    await new Promise<void>((done) => httpServer.listen(0, "127.0.0.1", done));
    const baseOrigin =
      "http://127.0.0.1:" + (httpServer.address() as { port: number }).port;
    const policy = { allowedOrigins: [baseOrigin], requestRules: {} };
    const abortSignal = new AbortController().signal;
    try {
      expect(
        (await fetchVectorTile(policy, baseOrigin + "/404", abortSignal))
          .byteLength,
      ).toBe(0);
      expect(
        (await fetchVectorTile(policy, baseOrigin + "/204", abortSignal))
          .byteLength,
      ).toBe(0);
      expect(
        (await fetchVectorTile(policy, baseOrigin + "/200", abortSignal))
          .byteLength,
      ).toBe(4);
      await expect(
        fetchVectorTile(policy, baseOrigin + "/503", abortSignal),
      ).rejects.toBeInstanceOf(TileResponseError);
      await expect(
        fetchVectorTile(policy, "https://elsewhere.invalid/1", abortSignal),
      ).rejects.toMatchObject({ kind: "origin" });
    } finally {
      httpServer.closeAllConnections();
      await new Promise((done) => httpServer.close(done));
    }
  });
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { VectorTile as OracleTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { afterAll, describe, expect, it } from "vitest";

import {
  VECTOR_TILE_EXTENT,
  VectorTileFormatError,
  decodeVectorTile,
  featureProperties,
  type VectorTileLayer,
} from "./vectorTile";

const samples = resolve(import.meta.dirname, "../../../test/fixtures/vector");
const readFixture = (name: string) =>
  new Uint8Array(readFileSync(resolve(samples, name)));
const tileSet = ["omt-z14.mvt", "omt-z0.mvt", "edge-cases.mvt"];

const featureGeometry = (mapLayer: VectorTileLayer, feature: number) => {
  const pieces: [number, number][][] = [];
  for (
    let piece = mapLayer.featureParts[feature]!;
    piece < mapLayer.featureParts[feature + 1]!;
    piece++
  ) {
    const vertices: [number, number][] = [];
    for (
      let position = mapLayer.partPoints[piece]!;
      position < mapLayer.partPoints[piece + 1]!;
      position++
    )
      vertices.push([
        mapLayer.coordinates[2 * position]!,
        mapLayer.coordinates[2 * position + 1]!,
      ]);
    pieces.push(vertices);
  }
  return pieces;
};

const decodeReference = (bytes: Uint8Array) => {
  const mapTile = new OracleTile(new PbfReader(bytes));
  return Object.values(mapTile.layers).map((mapLayer) => {
    const scale = VECTOR_TILE_EXTENT / mapLayer.extent;
    return {
      name: mapLayer.name,
      version: mapLayer.version,
      extent: mapLayer.extent,
      features: Array.from({ length: mapLayer.length }, (_, layerIndex) => {
        const mapFeature = mapLayer.feature(layerIndex);
        return {
          id: mapFeature.id,
          type: mapFeature.type,
          properties: { ...mapFeature.properties },
          geometry:
            mapFeature.type === 0
              ? []
              : mapFeature
                  .loadGeometry()
                  .map((piece) =>
                    piece.map(({ x: tileX, y: tileY }): [number, number] => [
                      Math.round(tileX * scale) + 0,
                      Math.round(tileY * scale) + 0,
                    ]),
                  ),
        };
      }),
    };
  });
};

const decodeActual = (bytes: Uint8Array) =>
  [...decodeVectorTile(bytes).layers.values()]
    // The reference drops layers without features.
    .filter((mapLayer) => mapLayer.length > 0)
    .map((mapLayer) => ({
      name: mapLayer.name,
      version: mapLayer.version,
      extent: mapLayer.extent,
      features: Array.from({ length: mapLayer.length }, (_, layerIndex) => ({
        id: Number.isNaN(mapLayer.ids[layerIndex])
          ? undefined
          : mapLayer.ids[layerIndex],
        type: mapLayer.types[layerIndex],
        properties: { ...featureProperties(mapLayer, layerIndex) },
        geometry: featureGeometry(mapLayer, layerIndex),
      })),
    }));

describe("decodeVectorTile", () => {
  it.each(tileSet)("decodes %s like @mapbox/vector-tile", (name) => {
    const bytes = readFixture(name);
    const expected = decodeReference(bytes);
    expect(expected.length).toBeGreaterThan(2);
    expect(decodeActual(bytes)).toEqual(expected);
  });

  it("finds OpenMapTiles layers used by Positron", () => {
    const mapTile = decodeVectorTile(readFixture("omt-z14.mvt"));
    expect([...mapTile.layers.keys()]).toEqual([
      "water",
      "waterway",
      "landcover",
      "landuse",
      "park",
      "building",
      "boundary",
      "aeroway",
      "transportation",
      "transportation_name",
      "place",
      "water_name",
      "aerodrome_label",
      "housenumber",
    ]);
    const placeLabel = mapTile.layers.get("place")!;
    expect(featureProperties(placeLabel, 0).name).toBe(
      "Springfield\nСпрингфилд",
    );
    expect(featureProperties(placeLabel, 0).rank).toBe(4);
    expect(featureProperties(placeLabel, 0).missing).toBeUndefined();
    expect(placeLabel.ids[3]).toBeNaN();
    const water = mapTile.layers.get("water")!;
    expect(featureGeometry(water, 0)[0]![0]).toEqual([-128, -128]);
    expect(water.extent).toBe(4096);
  });

  it("reads every MVT value variant", () => {
    const items = decodeVectorTile(readFixture("edge-cases.mvt")).layers.get(
      "values",
    )!;
    expect(featureProperties(items, 0)).toEqual({
      string: "repeated",
      empty: "",
      utf8: "Zürich 東京 😀",
      float: 1.5,
      double: -1234.5678,
      int: 42,
      negative_int: -9007199254740991,
      uint: 2 ** 40,
      sint: -77,
      true: true,
      false: false,
    });
    expect(featureProperties(items, 0).string).toBe("repeated");
    expect(items.ids[0]).toBe(0);
    expect(items.ids[1]).toBe(Number.MAX_SAFE_INTEGER);
    expect(featureGeometry(items, 1)).toEqual([
      [[200, 200]],
      [[-100, 8400]],
      [[8192, 0]],
    ]);
  });

  it("scales coordinates to 8192 units", () => {
    const { layers } = decodeVectorTile(readFixture("edge-cases.mvt"));
    expect(featureGeometry(layers.get("small_extent")!, 0)).toEqual([
      [
        [0, 0],
        [8176, 48],
        [-128, 8320],
      ],
    ]);
    expect(layers.get("small_extent")!.version).toBe(1);
    expect(featureGeometry(layers.get("large_extent")!, 0)).toEqual([
      [
        [1, 2],
        [8192, 3],
        [-1, 8193],
      ],
    ]);
    expect(featureGeometry(layers.get("odd_extent")!, 0)).toEqual([
      [
        [0, 0],
        [8192, 2],
        [2048, 8190],
      ],
    ]);
    expect(layers.get("empty")!.length).toBe(0);
  });

  it("substitutes U+FFFD for broken UTF-8", () => {
    const { layers } = decodeVectorTile(readFixture("edge-cases.mvt"));
    expect(featureProperties(layers.get("invalid_utf8")!, 0)).toEqual({
      name: "A\uFFFDB",
    });
  });

  it("reads only selected layers", () => {
    const tile = decodeVectorTile(readFixture("omt-z14.mvt"), {
      layers: ["water", "place", "absent"],
    });
    expect([...tile.layers.keys()]).toEqual(["water", "place"]);
  });

  it("reads buffers and views with nonzero offsets", () => {
    const byteView = readFixture("omt-z0.mvt");
    const padded = new Uint8Array(byteView.length + 7);
    padded.set(byteView, 7);
    const expected = decodeActual(byteView);
    expect(decodeActual(padded.subarray(7))).toEqual(expected);
    expect([
      ...decodeVectorTile(byteView.slice().buffer).layers.keys(),
    ]).toEqual(expected.map(({ name: fieldName }) => fieldName));
  });
});

describe("vector tile validation", () => {
  const reportedErrors = JSON.parse(
    readFileSync(resolve(samples, "malformed/errors.json"), "utf8"),
  ) as Record<string, string>;

  it("exercises all validation rules", () => {
    expect(Object.keys(reportedErrors).length).toBeGreaterThanOrEqual(20);
  });

  it.each(Object.entries(reportedErrors))("diagnoses %s", (name, message) => {
    const bytes = readFixture("malformed/" + name);
    let caughtError: unknown;
    try {
      decodeVectorTile(bytes);
    } catch (cause) {
      caughtError = cause;
    }
    expect(caughtError).toBeInstanceOf(VectorTileFormatError);
    expect((caughtError as Error).message).toContain(message);
  });

  const decodesOrRejects = (byteView: Uint8Array) => {
    try {
      const mapTile = decodeVectorTile(byteView);
      for (const mapLayer of mapTile.layers.values()) {
        const pieces = mapLayer.featureParts[mapLayer.length]!;
        if (mapLayer.partPoints[pieces]! * 2 !== mapLayer.coordinates.length)
          throw new Error("Inconsistent geometry offsets in " + mapLayer.name);
      }
      return "decoded";
    } catch (cause) {
      if (!(cause instanceof VectorTileFormatError)) throw cause;
      return "rejected";
    }
  };

  it.each(tileSet)("decodes or rejects shortened copies of %s", (name) => {
    const byteView = readFixture(name);
    const results = new Set<string>();
    const step = Math.ceil(byteView.length / 1000);
    for (let length = 0; length < byteView.length; length += step)
      results.add(decodesOrRejects(byteView.subarray(0, length)));
    expect(results).toEqual(new Set(["decoded", "rejected"]));
  });

  it.each(tileSet)("decodes or rejects damaged copies of %s", (name) => {
    const bytes = readFixture(name);
    let randomSeed = 0x5eed;
    const nextValue = () =>
      (randomSeed = (Math.imul(randomSeed, 1664525) + 1013904223) >>> 0);
    const results = new Set<string>();
    for (let trial = 0; trial < 1000; trial++) {
      const copy = bytes.slice();
      for (let bitFlips = 1 + (nextValue() % 4); bitFlips > 0; bitFlips--)
        copy[nextValue() % copy.length] = nextValue() & 0xff;
      results.add(decodesOrRejects(copy));
    }
    expect(results.has("rejected")).toBe(true);
  });
});

describe("generated fixtures", () => {
  const out = mkdtempSync(join(tmpdir(), "vector-fixtures-"));
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("reproduce the generated tiles", () => {
    execFileSync(process.execPath, [
      resolve(
        import.meta.dirname,
        "../../../scripts/generateVectorFixtures.ts",
      ),
      out,
    ]);
    const list = (base: string, folder = base): string[] =>
      readdirSync(folder, { withFileTypes: true }).flatMap((sample) =>
        sample.isDirectory()
          ? list(base, join(folder, sample.name))
          : [relative(base, join(folder, sample.name))],
      );
    const written = list(out).sort();
    expect(list(samples).sort()).toEqual(written);
    expect(written.length).toBeGreaterThan(30);
    for (const fieldName of written)
      expect(
        Buffer.compare(
          readFileSync(join(out, fieldName)),
          readFileSync(join(samples, fieldName)),
        ),
        fieldName,
      ).toBe(0);
  });
});

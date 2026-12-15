import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { partArea } from "../mvt/rings";
import {
  GeometryType,
  decodeVectorTile,
  type VectorTileLayer,
} from "../mvt/vectorTile";
import {
  MAX_POLYGON_RINGS,
  addPolygonFeature,
  createFillBuilder,
  featurePolygons,
} from "./fillBucket";

const mapTile = decodeVectorTile(
  readFileSync(resolve("test/fixtures/vector/omt-z14.mvt")),
);

const triangulated = (mapLayer: VectorTileLayer, mapFeature: number) => {
  const builder = createFillBuilder();
  addPolygonFeature(builder, mapLayer, mapFeature);
  return {
    vertices: builder.vertices.finish(),
    indices: builder.indices.finish(),
  };
};

const meshArea = (vertexData: Int16Array, indexData: Uint32Array) => {
  let accumulator = 0;
  for (let itemIndex = 0; itemIndex < indexData.length; itemIndex += 3) {
    const [first, second, third] = [
      indexData[itemIndex]!,
      indexData[itemIndex + 1]!,
      indexData[itemIndex + 2]!,
    ];
    accumulator +=
      Math.abs(
        (vertexData[2 * second]! - vertexData[2 * first]!) *
          (vertexData[2 * third + 1]! - vertexData[2 * first + 1]!) -
          (vertexData[2 * third]! - vertexData[2 * first]!) *
            (vertexData[2 * second + 1]! - vertexData[2 * first + 1]!),
      ) / 2;
  }
  return accumulator;
};

describe("addPolygonFeature", () => {
  it("deducts interior rings from fixture areas", () => {
    let checked = 0;
    for (const mapLayer of mapTile.layers.values())
      for (let mapFeature = 0; mapFeature < mapLayer.length; mapFeature++) {
        if (mapLayer.types[mapFeature] !== GeometryType.Polygon) continue;
        const expectedValue = featurePolygons(mapLayer, mapFeature).reduce(
          (accumulator, [outer, ...holes]) =>
            accumulator +
            Math.abs(partArea(mapLayer, outer!)) -
            holes.reduce(
              (total, hole) => total + Math.abs(partArea(mapLayer, hole)),
              0,
            ),
          0,
        );
        const { vertices: vertexData, indices: indexData } = triangulated(
          mapLayer,
          mapFeature,
        );
        expect(
          meshArea(vertexData, indexData),
          mapLayer.name + " " + mapFeature,
        ).toBeCloseTo(expectedValue, 6);
        expect(
          indexData.every((itemIndex) => itemIndex < vertexData.length / 2),
        ).toBe(true);
        checked++;
      }
    expect(checked).toBe(17);
  });

  it("triangulates several exteriors with holes", () => {
    const water = mapTile.layers.get("water")!;
    const { vertices: vertexData, indices: indexData } = triangulated(water, 1);
    const waterBodies = (800 * 600 - 150 * 150 + 400 * 300) * 4;
    expect(meshArea(vertexData, indexData)).toBe(waterBodies);
    expect(featurePolygons(water, 1).map((shape) => shape.length)).toEqual([
      2, 1,
    ]);
  });

  it("keeps the outer ring and largest holes when capped", () => {
    const interiors = MAX_POLYGON_RINGS + 9;
    const coords: number[] = [0, 0, 4096, 0, 4096, 4096, 0, 4096, 0, 0];
    const partVertices = [0];
    partVertices.push(coords.length / 2);
    for (let hole = 0; hole < interiors; hole++) {
      const localX = 10 + (hole % 25) * 160;
      const localY = 10 + Math.floor(hole / 25) * 160;
      const dimension = 1 + (hole % 9);
      coords.push(
        localX,
        localY,
        localX,
        localY + dimension,
        localX + dimension,
        localY + dimension,
        localX + dimension,
        localY,
        localX,
        localY,
      );
      partVertices.push(coords.length / 2);
    }
    const mapLayer: VectorTileLayer = {
      name: "many",
      version: 2,
      extent: 8192,
      keys: [],
      values: [],
      length: 1,
      types: Uint8Array.of(GeometryType.Polygon),
      ids: Float64Array.of(Number.NaN),
      tagOffsets: Uint32Array.of(0, 0),
      tags: new Uint32Array(0),
      featureParts: Uint32Array.of(0, interiors + 1),
      partPoints: Uint32Array.from(partVertices),
      coordinates: Int32Array.from(coords),
    };
    const [shape] = featurePolygons(mapLayer, 0);
    expect(shape).toHaveLength(MAX_POLYGON_RINGS);
    expect(shape![0]).toBe(0);
    const area = (piece: number) => Math.abs(partArea(mapLayer, piece));
    const retainedRings = shape!.slice(1).map(area);
    const largest = Array.from({ length: interiors }, (_, hole) =>
      area(hole + 1),
    )
      .sort((first, second) => second - first)
      .slice(0, MAX_POLYGON_RINGS - 1);
    expect(retainedRings.reduce((sum, value) => sum + value, 0)).toBe(
      largest.reduce((sum, sample) => sum + sample, 0),
    );
    const { vertices: vertexData, indices: indexData } = triangulated(
      mapLayer,
      0,
    );
    expect(meshArea(vertexData, indexData)).toBe(
      4096 * 4096 - retainedRings.reduce((sum, area) => sum + area, 0),
    );
  });
});

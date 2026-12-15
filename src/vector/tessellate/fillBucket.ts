import earcut from "earcut";
import { classifyRings, partArea } from "../mvt/rings";
import type { VectorTileLayer } from "../mvt/vectorTile";
import {
  clampInt16,
  growableInt16,
  growableUint32,
  type GrowableUint32,
} from "./growable";

/** Count the exterior against the ring limit. */
export const MAX_POLYGON_RINGS = 500;

type FillMeshBuilder = {
  readonly vertices: ReturnType<typeof growableInt16>;
  readonly indices: GrowableUint32;
};

export const createFillBuilder = (): FillMeshBuilder => ({
  vertices: growableInt16(8192),
  indices: growableUint32(8192),
});

/** Keep the exterior followed by the largest holes that fit. */
export const featurePolygons = (
  mapLayer: VectorTileLayer,
  mapFeature: number,
): number[][] =>
  classifyRings(mapLayer, mapFeature).map((shape) => {
    if (shape.length <= MAX_POLYGON_RINGS) return shape;
    const holes = shape
      .slice(1)
      .map((piece) => ({
        part: piece,
        area: Math.abs(partArea(mapLayer, piece)),
      }))
      .sort((a, second) => second.area - a.area || a.part - second.part)
      .slice(0, MAX_POLYGON_RINGS - 1)
      .map(({ part: piece }) => piece)
      .sort((a, second) => a - second);
    return [shape[0]!, ...holes];
  });

/** Triangulate one feature with earcut. */
export const addPolygonFeature = (
  builder: FillMeshBuilder,
  mapLayer: VectorTileLayer,
  mapFeature: number,
): void => {
  const { coordinates: coords, partPoints } = mapLayer;
  for (const shape of featurePolygons(mapLayer, mapFeature)) {
    const coordinatesFlat: number[] = [];
    const interiors: number[] = [];
    for (const [contour, piece] of shape.entries()) {
      const first = partPoints[piece]!;
      const stop = partPoints[piece + 1]!;
      if (stop === first) continue;
      if (contour > 0) interiors.push(coordinatesFlat.length / 2);
      for (let position = first; position < stop; position++)
        coordinatesFlat.push(
          clampInt16(coords[2 * position]!),
          clampInt16(coords[2 * position + 1]!),
        );
    }
    const firstVertex = builder.vertices.length / 2;
    builder.vertices.append(coordinatesFlat);
    const triangles = earcut(coordinatesFlat, interiors, 2);
    for (let itemIndex = 0; itemIndex < triangles.length; itemIndex += 3)
      builder.indices.push3(
        firstVertex + triangles[itemIndex]!,
        firstVertex + triangles[itemIndex + 1]!,
        firstVertex + triangles[itemIndex + 2]!,
      );
  }
};

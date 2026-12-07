import type { Bounds, Vec3 } from "../core/geometry";
import type { DecodedGaussianPrimitive } from "./decode/types";
import {
  createGaussianShapeWriter,
  gaussianModelCamera,
  writeGaussianColor,
} from "./gaussianGeometry";

export const SPLAT_PAGE_TUPLES = 4096;
export const SPLAT_TUPLE_FLOATS = 16;

export type SplatLightingSource = {
  readonly firstPage: number;
  readonly primitive: DecodedGaussianPrimitive;
};

export type SplatColorUpdate = {
  readonly page: number;
  readonly colors: Float32Array<ArrayBuffer>;
};

export type SplatTilePages = {
  readonly id: string;
  readonly depth: number;
  readonly bounds: Bounds;
  readonly appearance: {
    readonly eye: Vec3;
    readonly sources: readonly SplatLightingSource[];
  };
  readonly pages: readonly {
    readonly origin: [number, number, number];
    readonly tuples: Float32Array<ArrayBuffer>;
  }[];
};

export type SplatPagePreparation = Pick<SplatTilePages, "id" | "depth"> & {
  readonly eye: Vec3;
};

export const packSplatPages = (
  primitives: readonly DecodedGaussianPrimitive[],
  { id, depth, eye }: SplatPagePreparation,
): SplatTilePages => {
  const pages: SplatTilePages["pages"][number][] = [];
  const sources: SplatLightingSource[] = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const primitive of primitives) {
    if (primitive.harmonicDegree)
      sources.push({ firstPage: pages.length, primitive });
    const matrix = primitive.modelToScene;
    const localEye = gaussianModelCamera(matrix, eye);
    const count = primitive.positions.length / 3;
    const scales = new Float32Array(Math.min(SPLAT_PAGE_TUPLES, count) * 3);
    const rotations = new Float32Array(Math.min(SPLAT_PAGE_TUPLES, count) * 4);
    const writeShape = createGaussianShapeWriter(
      matrix,
      primitive.scales,
      primitive.rotations,
      scales,
      rotations,
    );
    const basis = new Float64Array(16);
    for (let first = 0; first < count; first += SPLAT_PAGE_TUPLES) {
      const length = Math.min(count - first, SPLAT_PAGE_TUPLES);
      const tuples = new Float32Array(length * SPLAT_TUPLE_FLOATS);
      const offset = first * 3;
      const x0 = primitive.positions[offset]!;
      const y0 = primitive.positions[offset + 1]!;
      const z0 = primitive.positions[offset + 2]!;
      const origin: [number, number, number] = [
        matrix[0]! * x0 + matrix[4]! * y0 + matrix[8]! * z0 + matrix[12]!,
        matrix[1]! * x0 + matrix[5]! * y0 + matrix[9]! * z0 + matrix[13]!,
        matrix[2]! * x0 + matrix[6]! * y0 + matrix[10]! * z0 + matrix[14]!,
      ];
      for (let index = 0; index < length; index += 1) {
        const splat = first + index;
        const p = splat * 3;
        const at = index * SPLAT_TUPLE_FLOATS;
        const x = primitive.positions[p]! - x0;
        const y = primitive.positions[p + 1]! - y0;
        const z = primitive.positions[p + 2]! - z0;
        for (let axis = 0; axis < 3; axis += 1) {
          const offset =
            matrix[axis]! * x + matrix[axis + 4]! * y + matrix[axis + 8]! * z;
          tuples[at + axis] = offset;
          const coordinate = origin[axis]! + tuples[at + axis]!;
          min[axis] = Math.min(min[axis]!, coordinate);
          max[axis] = Math.max(max[axis]!, coordinate);
        }
        writeShape(splat, index);
        for (let axis = 0; axis < 3; axis += 1)
          tuples[at + 4 + axis] = scales[index * 3 + axis]!;
        for (let component = 0; component < 4; component += 1)
          tuples[at + 8 + component] = rotations[index * 4 + component]!;
        writeGaussianColor(primitive, splat, localEye, tuples, at + 12, basis);
        tuples[at + 3] = tuples[at + 15]!;
      }
      pages.push({ origin, tuples });
    }
  }
  return {
    id,
    depth,
    bounds: { min, max },
    pages,
    appearance: { eye, sources },
  };
};

export const relightSplatPages = (
  sources: readonly SplatLightingSource[],
  eye: Vec3,
): SplatColorUpdate[] => {
  const updates: SplatColorUpdate[] = [];
  const basis = new Float64Array(16);
  for (const { primitive, firstPage } of sources) {
    const localEye = gaussianModelCamera(primitive.modelToScene, eye);
    const count = primitive.positions.length / 3;
    for (let first = 0; first < count; first += SPLAT_PAGE_TUPLES) {
      const length = Math.min(count - first, SPLAT_PAGE_TUPLES);
      const colors = new Float32Array(length * 4);
      for (let i = 0; i < length; i += 1)
        writeGaussianColor(
          primitive,
          first + i,
          localEye,
          colors,
          i * 4,
          basis,
        );
      updates.push({ page: firstPage + first / SPLAT_PAGE_TUPLES, colors });
    }
  }
  return updates;
};

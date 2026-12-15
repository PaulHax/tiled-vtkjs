import type { Bounds, Vec3 } from "../core/geometry";
import type { Mat16 } from "../core/mat4";
import type { DecodedGaussianPrimitive } from "./decode/types";
import {
  createGaussianShapeWriter,
  gaussianModelCamera,
  invertPlacement,
  writeGaussianColor,
} from "./gaussianGeometry";
import { includeSupportedSplat } from "./splatSupport";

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

export type HarmonicDegree = 0 | 1 | 2 | 3;

/**
 * Pack RGB triples for nonconstant bands through index (degree + 1)^2 - 1 in
 * signed bytes at scale 128.
 */
type PageHarmonics = Readonly<{
  degree: 1 | 2 | 3;
  coefficients: Int8Array<ArrayBuffer>;
  /** Scene-to-model direction matrix in row order. */
  frame: readonly number[];
}>;

/** Bytes of signed coefficients per tuple. */
export const harmonicsPerSplat = (shDegree: HarmonicDegree) =>
  ((shDegree + 1) ** 2 - 1) * 3;

export type SplatTilePages = {
  readonly id: string;
  readonly depth: number;
  readonly bounds: Bounds;
  /** Cutoff used for these bounds. */
  readonly coverageCutoff: number;
  readonly appearance: {
    readonly eye: Vec3;
    readonly sources: readonly SplatLightingSource[];
  };
  readonly pages: readonly {
    readonly origin: [number, number, number];
    readonly tuples: Float32Array<ArrayBuffer>;
    /** Scene bounds of surviving splats, possibly empty. */
    readonly coverage?: Bounds;
    /** Present only with GPU shading. */
    readonly harmonics?: PageHarmonics;
  }[];
};

type GaussianPage = SplatTilePages["pages"][number];

export const splatPageCount = ({ tuples }: Pick<GaussianPage, "tuples">) =>
  tuples.length / SPLAT_TUPLE_FLOATS;

export const splatTileCount = ({
  pages: pageList,
}: Pick<SplatTilePages, "pages">) =>
  pageList.reduce((total, page) => total + splatPageCount(page), 0);

/** Different primitives can contribute different bands. */
export const splatTileHarmonicDegree = ({
  pages: pageList,
}: Pick<SplatTilePages, "pages">): HarmonicDegree =>
  pageList.reduce<HarmonicDegree>(
    (shDegree, storagePage) =>
      Math.max(shDegree, storagePage.harmonics?.degree ?? 0) as HarmonicDegree,
    0,
  );

export type SplatPagePreparation = Pick<
  SplatTilePages,
  "id" | "depth" | "coverageCutoff"
> & {
  readonly eye: Vec3;
  /**
   * Zero uses CPU colors at rest. Higher values cap the bands evaluated on the
   * GPU.
   */
  readonly harmonicDegree?: HarmonicDegree;
};

const shFrame = (matrix: Mat16) => {
  const inverseMatrix = invertPlacement(matrix);
  return [0, 1, 2].flatMap((currentRow) =>
    [0, 1, 2].map((col) => inverseMatrix[col * 4 + currentRow]!),
  );
};

const pageCoefficients = (
  meshPrimitive: DecodedGaussianPrimitive,
  shDegree: 1 | 2 | 3,
  frameState: readonly number[],
  firstItem: number,
  spanLength: number,
): PageHarmonics => {
  const pageStride = harmonicsPerSplat(shDegree);

  const { quantizedHarmonics, sphericalHarmonics } = meshPrimitive;
  const sourceStride = harmonicsPerSplat(meshPrimitive.harmonicDegree);
  if (quantizedHarmonics && pageStride === sourceStride) {
    return {
      degree: shDegree,
      frame: frameState,
      coefficients: quantizedHarmonics.slice(
        firstItem * sourceStride,
        (firstItem + spanLength) * sourceStride,
      ),
    };
  }
  const coefficients = new Int8Array(spanLength * pageStride);
  for (let itemIndex = 0; itemIndex < spanLength; itemIndex += 1) {
    const splat = firstItem + itemIndex;
    for (let value = 0; value < pageStride; value += 1)
      coefficients[itemIndex * pageStride + value] = quantizedHarmonics
        ? quantizedHarmonics[splat * sourceStride + value]!
        : Math.max(
            -128,
            Math.min(
              127,
              Math.round(
                128 *
                  sphericalHarmonics[splat * (sourceStride + 3) + 3 + value]!,
              ),
            ),
          );
  }
  return { degree: shDegree, coefficients, frame: frameState };
};

export const packSplatPages = (
  primitives: readonly DecodedGaussianPrimitive[],
  {
    id: identifier,
    depth,
    eye,
    coverageCutoff,
    harmonicDegree = 0,
  }: SplatPagePreparation,
): SplatTilePages => {
  const pages: SplatTilePages["pages"][number][] = [];
  const sources: SplatLightingSource[] = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const primitive of primitives) {
    const shaderDegree = Math.min(
      primitive.harmonicDegree,
      harmonicDegree,
    ) as HarmonicDegree;
    if (primitive.harmonicDegree && !shaderDegree)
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
    const frameState = shaderDegree ? shFrame(matrix) : undefined;
    const baseColorStride = primitive.quantizedHarmonics
      ? 3
      : 3 * (primitive.harmonicDegree + 1) ** 2;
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
      const lower: [number, number, number] = [Infinity, Infinity, Infinity];
      const upper: [number, number, number] = [-Infinity, -Infinity, -Infinity];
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
        if (shaderDegree) {
          // Higher bands must contribute before color clamping.
          for (let channel = 0; channel < 3; channel += 1)
            tuples[at + 12 + channel] =
              0.5 +
              0.2820947917738781 *
                primitive.sphericalHarmonics[
                  splat * baseColorStride + channel
                ]!;
          tuples[at + 15] = primitive.opacities[splat]!;
        } else
          writeGaussianColor(
            primitive,
            splat,
            localEye,
            tuples,
            at + 12,
            basis,
          );
        tuples[at + 3] = tuples[at + 15]!;
        includeSupportedSplat(tuples, at, origin, coverageCutoff, lower, upper);
      }
      pages.push({
        origin,
        tuples,
        ...(lower[0] <= upper[0]
          ? { coverage: { min: lower, max: upper } }
          : {}),
        ...(shaderDegree
          ? {
              harmonics: pageCoefficients(
                primitive,
                shaderDegree,
                frameState!,
                first,
                length,
              ),
            }
          : {}),
      });
    }
  }
  return {
    id: identifier,
    depth,
    bounds: { min, max },
    coverageCutoff,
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

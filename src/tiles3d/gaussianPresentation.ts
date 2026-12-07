import type { CameraView } from "../core/camera";
import { gaussianModelCamera, writeGaussianColor } from "./gaussianGeometry";
import type {
  GaussianAttributes,
  GaussianPackedRange,
  GaussianTupleRange,
} from "./gaussianPacking";

/** Translate the sort worker's dense permutation to stable atlas slots. */
export function* stageGaussianOrder(
  ranges: readonly GaussianTupleRange[],
  sorted: Uint32Array,
  order: Uint32Array,
  drawToStorage: Uint32Array,
  mappingStep: number,
  orderStep: number,
) {
  let drawnOffset = 0;
  for (const { offset, count } of ranges) {
    const base = drawnOffset;
    drawnOffset += count;
    for (let first = 0; first < count; first += mappingStep) {
      const end = Math.min(count, first + mappingStep);
      yield {
        stage: "remap",
        bytes: (end - first) * 4,
        run() {
          for (let index = first; index < end; index++)
            drawToStorage[base + index] = offset + index;
        },
      };
    }
  }
  for (let first = 0; first < order.length; first += orderStep) {
    const end = Math.min(order.length, first + orderStep);
    yield {
      stage: "remap",
      bytes: (end - first) * 8,
      run() {
        for (let index = first; index < end; index++) {
          const id = sorted[index]!;
          const offset = drawToStorage[id];
          if (offset === undefined || offset === 0xffffffff)
            throw new Error("Gaussian sort returned an invalid draw index");
          drawToStorage[id] = 0xffffffff;
          order[index] = offset;
        }
      },
    };
  }
}

type GaussianAttributePlan<Range extends GaussianPackedRange> = {
  attributes: GaussianAttributes;
  ranges: readonly Range[];
  camera: CameraView["position"];
  recolor: (range: Range) => boolean;
  colorTuplesPerStep: number;
};

/** Prepare view-dependent colors in the CPU page data before upload. */
export function* stageGaussianAttributes<Range extends GaussianPackedRange>({
  attributes,
  ranges,
  camera,
  recolor,
  colorTuplesPerStep,
}: GaussianAttributePlan<Range>) {
  const colorUpdates: [number, number][] = [];
  const basis = new Float64Array(16);
  for (const range of ranges) {
    const { allocationRevision, offset, count, primitive } = range;
    const harmonic = primitive.harmonicDegree > 0;
    const evaluated = attributes.colorViews.get(allocationRevision);
    const currentColors = evaluated?.every(
      (value, axis) => value === camera[axis],
    );
    if (!harmonic || (currentColors && !recolor(range))) continue;
    const modelCamera =
      harmonic && !currentColors
        ? gaussianModelCamera(range.matrix, camera)
        : null;
    if (modelCamera) {
      // A cancelled slice may leave a mix of two views in this CPU range.
      attributes.colorViews.delete(allocationRevision);
      for (let first = 0; first < count; first += colorTuplesPerStep) {
        const size = Math.min(colorTuplesPerStep, count - first);
        yield {
          stage: "harmonics",
          bytes: size * 16,
          run() {
            for (let index = first; index < first + size; index++)
              writeGaussianColor(
                primitive,
                index,
                modelCamera,
                attributes.colors,
                (offset + index) * 4,
                basis,
              );
          },
        };
      }
      attributes.colorViews.set(allocationRevision, [...camera]);
    }
    colorUpdates.push([offset, count]);
  }
  return colorUpdates;
}

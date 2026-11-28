import vtkWebGPUGaussianPageStorage, {
  TUPLE_BYTES,
  TUPLE_FLOATS,
} from "@kitware/vtk.js/Rendering/WebGPU/GaussianPageStorage";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";

import type { GaussianAttributes } from "./gaussianPacking";

const pageAlignment = 4096;
type Range = readonly [offset: number, count: number];

export const createWebGpuGaussianPages = (positions: Float32Array) => {
  const capacity = positions.length / 3;
  const pageTupleCount =
    capacity % pageAlignment === 0 ? pageAlignment : capacity;
  const storage = vtkWebGPUGaussianPageStorage.newInstance({
    pageTupleCount,
    pageCount: capacity / pageTupleCount,
  });
  for (let page = 0; page < storage.getPageCount(); page++)
    storage.allocatePage();

  const allocations = new Map<string, number>();
  let generation = 0;
  function* uploads(
    device: vtkWebGPUDevice,
    attributes: GaussianAttributes,
    ranges: readonly Range[],
    maximumTuples: number,
    onUpload: (bytes: number) => void,
  ) {
    let scratch: Float32Array | undefined;
    for (const [start, count] of ranges) {
      const end = start + count;
      for (let first = start; first < end;) {
        const page = Math.floor(first / pageTupleCount);
        const offset = first % pageTupleCount;
        const length = Math.min(
          end - first,
          pageTupleCount - offset,
          maximumTuples,
        );
        const startTuple = first;
        yield {
          bytes: length * TUPLE_BYTES,
          requiresPaint: true,
          run() {
            const nextGeneration = storage.attachDevice(device);
            if (nextGeneration !== generation) {
              allocations.clear();
              generation = nextGeneration;
            }
            if (!scratch || scratch.length < length * TUPLE_FLOATS)
              scratch = new Float32Array(length * TUPLE_FLOATS);
            for (let i = 0; i < length; i++) {
              const xyz = (startTuple + i) * 3;
              const rgba = (startTuple + i) * 4;
              const base = i * TUPLE_FLOATS;
              for (let axis = 0; axis < 3; axis++) {
                scratch[base + axis] = attributes.positions[xyz + axis]!;
                scratch[base + 4 + axis] = attributes.scales[xyz + axis]!;
              }
              scratch[base + 3] = attributes.colors[rgba + 3]!;
              for (let channel = 0; channel < 4; channel++) {
                scratch[base + 8 + channel] =
                  attributes.rotations[rgba + channel]!;
                scratch[base + 12 + channel] =
                  attributes.colors[rgba + channel]!;
              }
            }
            onUpload(
              storage.writeTuples(
                page,
                offset,
                scratch.subarray(0, length * TUPLE_FLOATS),
              ),
            );
          },
        };
        first += length;
      }
    }
  }

  return {
    positions,
    storage,
    allocations,
    uploads,
    needsUpload(device: vtkWebGPUDevice) {
      return (
        !storage.getBuffer() ||
        storage.getDevice() !== device ||
        storage.getGeneration() !== generation
      );
    },
    dispose: () => storage.delete(),
  };
};

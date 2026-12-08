import type { Bounds, Vec3 } from "../../core/geometry";
import type { MeshTextureSlot, MeshTexturePage } from "./meshTexturePages";

import { MESH_VERTEX_STRIDE } from "../meshPageData";

export const VERTEX_STRIDE = MESH_VERTEX_STRIDE;
export const VERTEX_ATTRIBUTES = [
  { name: "vertexMC", offset: 0, format: "float32x3" },
  { name: "normalMC", offset: 12, format: "snorm8x4" },
  { name: "tcoordMC", offset: 16, format: "float32x2" },
  { name: "rgbaMC", offset: 24, format: "unorm8x4" },
] as const;

const floatsPerRow = 28;
const rowBytes = floatsPerRow * Float32Array.BYTES_PER_ELEMENT;
export const RANGE_STRUCT_WGSL =
  "struct TileRange { originHi: vec4f, originLo: vec4f, color: vec4f, rot0: vec4f, rot1: vec4f, rot2: vec4f, material: vec4f };";
type Block = { start: number; count: number };
type Region = { capacity: number; top: number; free: Block[] };
type Slab = {
  readonly vertex: GPUBuffer;
  readonly index: GPUBuffer;
  readonly vertices: Region;
  readonly indices: Region;
  readonly opaque: Map<MeshTexturePage, MeshRange[]>;
  readonly translucent: MeshRange[];
  ranges: number;
};
type RangeRow = {
  readonly origin: Vec3;
  readonly rgba?: readonly [number, number, number, number];
  readonly rotation?: readonly number[];
  readonly fade?: number;
  readonly image?: MeshTextureSlot;
  readonly alphaCutoff?: number;
  readonly unlit?: boolean;
  readonly opaque?: boolean;
  readonly doubleSided?: boolean;
};

type MeshRange = {
  readonly id: number;
  readonly slab: Slab;
  readonly vertex: Block;
  readonly index: Block;
  image?: MeshTextureSlot;
  translucent?: boolean;
  drawIndex: number;
  draws?: MeshRange[];
};

const take = (region: Region, count: number): Block | undefined => {
  for (const [index, block] of region.free.entries()) {
    if (count > block.count) continue;
    const start = block.start;
    block.start += count;
    block.count -= count;
    if (!block.count) region.free.splice(index, 1);
    return { start, count };
  }
  if (region.top + count > region.capacity) return;
  const start = region.top;
  region.top += count;
  return { start, count };
};

const releaseBlock = (region: Region, block: Block) => {
  let index = region.free.findIndex(({ start }) => start >= block.start);
  if (index < 0) index = region.free.length;
  const left = region.free[index - 1];
  const right = region.free[index];
  const mergeLeft = left && left.start + left.count === block.start;
  const mergeRight = right && block.start + block.count === right.start;
  const merged = {
    start: mergeLeft ? left.start : block.start,
    count:
      block.count +
      (mergeLeft ? left.count : 0) +
      (mergeRight ? right.count : 0),
  };
  region.free.splice(
    mergeLeft ? index - 1 : index,
    Number(!!mergeLeft) + Number(!!mergeRight),
  );
  if (merged.start + merged.count === region.top) region.top = merged.start;
  else region.free.splice(mergeLeft ? index - 1 : index, 0, merged);
};

export const createTileMeshStorage = (device: GPUDevice) => {
  const ranges = new Map<number, MeshRange>();
  const slabs: Slab[] = [];
  const releasedIds: number[] = [];
  const row = new Float32Array(floatsPerRow);
  let capacity = 256;
  let nextId = 0;
  const limits = device.limits;
  let bounds: Bounds | undefined;
  const newTable = (count: number) =>
    device.createBuffer({
      label: "mesh range table",
      size: count * rowBytes,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
  let table = newTable(capacity);
  const emptyPage: MeshTexturePage = {
    texture: device.createTexture({
      size: [1, 1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING,
      label: "untextured mesh binding",
    }),
    sampler: device.createSampler({ minFilter: "linear", magFilter: "linear" }),
  };

  const grow = () => {
    const maximum = Math.floor(limits.maxStorageBufferBindingSize / rowBytes);
    if (capacity >= maximum) throw new RangeError("Mesh range table is full");
    const nextCapacity = Math.min(maximum, capacity * 2);
    const next = newTable(nextCapacity);
    const encoder = device.createCommandEncoder({
      label: "grow mesh range table",
    });
    encoder.copyBufferToBuffer(table, 0, next, 0, capacity * rowBytes);
    device.queue.submit([encoder.finish()]);
    const retired = table;
    void device.queue.onSubmittedWorkDone().then(
      () => retired.destroy(),
      () => retired.destroy(),
    );
    table = next;
    capacity = nextCapacity;
  };

  const reserve = (slab: Slab, vertices: number, indices: number) => {
    const vertex = take(slab.vertices, vertices);
    if (!vertex) return;
    const index = take(slab.indices, indices);
    if (!index) {
      releaseBlock(slab.vertices, vertex);
      return;
    }
    const id = releasedIds.pop() ?? nextId++;
    const range: MeshRange = { id, slab, vertex, index, drawIndex: -1 };
    ranges.set(id, range);
    slab.ranges += 1;
    return range;
  };

  const hide = (range: MeshRange) => {
    if (range.drawIndex < 0) return;
    const draws = range.draws!;
    const last = draws.pop()!;
    if (range !== last) {
      last.drawIndex = range.drawIndex;
      draws[last.drawIndex] = last;
    }
    if (!range.translucent && !draws.length)
      range.slab.opaque.delete(range.image?.page ?? emptyPage);
    range.drawIndex = -1;
    range.draws = undefined;
  };

  const show = (range: MeshRange) => {
    if (range.drawIndex >= 0) return;
    let draws = range.slab.translucent;
    if (!range.translucent) {
      const page = range.image?.page ?? emptyPage;
      const opaque = range.slab.opaque;
      const batch = opaque.get(page);
      draws = batch ?? [];
      if (!batch) opaque.set(page, draws);
    }
    range.drawIndex = draws.length;
    range.draws = draws;
    draws.push(range);
  };

  return {
    table: () => table,
    slabs: () => slabs,
    hasTranslucent: () =>
      slabs.some(({ translucent }) => translucent.length > 0),
    defaultPage: () => emptyPage,
    setBounds(next: Bounds | undefined) {
      bounds = next;
    },
    bounds: () => bounds,
    allocate(vertexCount: number, indexCount: number) {
      if (!releasedIds.length && nextId >= capacity) grow();
      for (const slab of slabs) {
        const range = reserve(slab, vertexCount, indexCount);
        if (range) return range;
      }
      const vertices = Math.max(1 << 18, vertexCount);
      const indices = Math.max(1 << 20, indexCount);
      if (
        Math.max(vertices * VERTEX_STRIDE, indices * 4) > limits.maxBufferSize
      )
        throw new RangeError("Mesh range exceeds the device buffer limit");
      const slab: Slab = {
        vertex: device.createBuffer({
          label: "mesh vertex slab",
          size: vertices * VERTEX_STRIDE,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        }),
        index: device.createBuffer({
          label: "mesh index slab",
          size: indices * 4,
          usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        }),
        vertices: { capacity: vertices, top: 0, free: [] },
        indices: { capacity: indices, top: 0, free: [] },
        opaque: new Map(),
        translucent: [],
        ranges: 0,
      };
      slabs.push(slab);
      return reserve(slab, vertexCount, indexCount)!;
    },
    writeGeometry(
      range: MeshRange,
      vertices: Uint8Array<ArrayBuffer>,
      indices: Uint32Array<ArrayBuffer>,
    ) {
      device.queue.writeBuffer(
        range.slab.vertex,
        range.vertex.start * VERTEX_STRIDE,
        vertices,
      );
      device.queue.writeBuffer(
        range.slab.index,
        range.index.start * 4,
        indices,
      );
    },
    row(
      range: MeshRange,
      {
        origin,
        rgba = [1, 1, 1, 1],
        rotation,
        fade = 1,
        image,
        alphaCutoff = 0,
        unlit = false,
        opaque = true,
        doubleSided = true,
      }: RangeRow,
    ) {
      for (let axis = 0; axis < 3; axis += 1) {
        row[axis] = Math.fround(origin[axis]!);
        row[4 + axis] = origin[axis]! - row[axis]!;
      }
      row[3] = fade;
      row[7] = image?.layer ?? -1;
      range.image = image;
      row[24] = alphaCutoff;
      row[25] = Number(unlit);
      row[26] = Number(opaque);
      row[27] = Number(doubleSided);
      row.set(rgba, 8);
      for (let r = 0; r < 3; r += 1)
        for (let c = 0; c < 3; c += 1)
          row[12 + 4 * r + c] = rotation?.[3 * r + c] ?? Number(r === c);
      device.queue.writeBuffer(table, range.id * rowBytes, row);
    },
    show,
    setTranslucent(range: MeshRange, translucent: boolean) {
      if (range.translucent === translucent) return;
      const drawn = range.drawIndex >= 0;
      if (drawn) hide(range);
      range.translucent = translucent;
      if (drawn) show(range);
    },
    hide,
    release(range: MeshRange) {
      if (!ranges.delete(range.id)) return;
      hide(range);
      releaseBlock(range.slab.vertices, range.vertex);
      releaseBlock(range.slab.indices, range.index);
      releasedIds.push(range.id);
      const slab = range.slab;
      slab.ranges -= 1;
      if (slab.ranges === 0) {
        slabs.splice(slabs.indexOf(slab), 1);
        slab.vertex.destroy();
        slab.index.destroy();
      }
    },
    bytes: () =>
      table.size +
      4 +
      slabs.reduce((sum, slab) => sum + slab.vertex.size + slab.index.size, 0),
    dispose() {
      table.destroy();
      emptyPage.texture.destroy();
      for (const { vertex, index } of slabs) {
        vertex.destroy();
        index.destroy();
      }
      slabs.length = 0;
      ranges.clear();
    },
  };
};

export type TileMeshStorage = ReturnType<typeof createTileMeshStorage>;
export type TileMeshRange = ReturnType<TileMeshStorage["allocate"]>;

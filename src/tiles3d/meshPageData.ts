import { LITTLE_ENDIAN } from "../core/byteOrder";
import type { Bounds, Vec3 } from "../core/geometry";
import type { SubmittedMeshTile, SubmittedMeshPrimitive } from "./meshPicking";
import type {
  DecodedMaterial,
  DecodedMeshPrimitive,
  DecodedRgbaTexture,
  DecodedTexture,
} from "./decode/types";

export const MESH_VERTEX_STRIDE = 28;

export type MeshPagePrimitive = {
  readonly origin?: Vec3;
  readonly vertices: Uint8Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly material: DecodedMaterial;
  readonly vertexColors: boolean;
  /** Scene bounds relative to the primitive origin. */
  readonly bounds: Bounds;
};

export type MeshTilePages = {
  readonly id: string;
  readonly depth: number;
  readonly origin: Vec3;
  readonly primitives: readonly MeshPagePrimitive[];
  readonly pick: SubmittedMeshTile;
};

const clampedByte = (value: number) =>
  Math.round(Math.min(1, Math.max(0, value)) * 255);

const computeNormals = (positions: Float32Array, indices: Uint32Array) => {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3;
    const b = indices[i + 1]! * 3;
    const c = indices[i + 2]! * 3;
    const ux = positions[b]! - positions[a]!;
    const uy = positions[b + 1]! - positions[a + 1]!;
    const uz = positions[b + 2]! - positions[a + 2]!;
    const vx = positions[c]! - positions[a]!;
    const vy = positions[c + 1]! - positions[a + 1]!;
    const vz = positions[c + 2]! - positions[a + 2]!;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    normals[a] = normals[a]! + nx;
    normals[a + 1] = normals[a + 1]! + ny;
    normals[a + 2] = normals[a + 2]! + nz;
    normals[b] = normals[b]! + nx;
    normals[b + 1] = normals[b + 1]! + ny;
    normals[b + 2] = normals[b + 2]! + nz;
    normals[c] = normals[c]! + nx;
    normals[c + 1] = normals[c + 1]! + ny;
    normals[c + 2] = normals[c + 2]! + nz;
  }
  return normals;
};

const sequentialIndices = (count: number) => {
  const indexData = new Uint32Array(count);
  for (let itemIndex = 0; itemIndex < count; itemIndex += 1)
    indexData[itemIndex] = itemIndex;
  return indexData;
};

const VERTEX_STRIDE = MESH_VERTEX_STRIDE / 4;

const positionBounds = (
  vertexPositions: Float32Array,
  baseOrigin: Vec3,
): Bounds => {
  const lowerLimit: [number, number, number] = [Infinity, Infinity, Infinity];
  const upperLimit: [number, number, number] = [
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  for (let i = 0; i < vertexPositions.length; i += 3) {
    for (const axis of [0, 1, 2] as const) {
      const inputValue = baseOrigin[axis] + vertexPositions[i + axis]!;
      lowerLimit[axis] = Math.min(lowerLimit[axis], inputValue);
      upperLimit[axis] = Math.max(upperLimit[axis], inputValue);
    }
  }
  return { min: lowerLimit, max: upperLimit };
};

/** Exclude blended primitives. A fully blended tile has no bounds here. */
export const meshFootprintBounds = (
  mapTile: MeshTilePages,
): Bounds | undefined => {
  const lowerLimit: [number, number, number] = [Infinity, Infinity, Infinity];
  const upperLimit: [number, number, number] = [
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  let isOpaque = false;
  for (const {
    material: surfaceMaterial,
    bounds: extent,
  } of mapTile.primitives) {
    if (surfaceMaterial.raw.alphaMode === "BLEND") continue;
    isOpaque = true;
    for (const axis of [0, 1, 2] as const) {
      lowerLimit[axis] = Math.min(lowerLimit[axis], extent.min[axis]);
      upperLimit[axis] = Math.max(upperLimit[axis], extent.max[axis]);
    }
  }
  if (isOpaque) return { min: lowerLimit, max: upperLimit };
};

const packPrimitive = (
  mesh: DecodedMeshPrimitive,
  origin: Vec3,
): MeshPagePrimitive => {
  const count = mesh.positions.length / 3;
  const source = mesh.indices;
  const indices =
    source instanceof Uint32Array && source.buffer instanceof ArrayBuffer
      ? new Uint32Array(source.buffer, source.byteOffset, source.length)
      : source
        ? new Uint32Array(source)
        : sequentialIndices(count);
  const normals = mesh.normals ?? computeNormals(mesh.positions, indices);
  const { positions: vertexPositions, uvs, colors: palette } = mesh;
  const colorComponents = (palette?.length ?? 0) / count;
  const isOpaque = mesh.material.raw.alphaMode === "OPAQUE";
  const factors = [0, 1, 2, 3].map((first) =>
    palette && !(first === 3 && isOpaque)
      ? mesh.material.baseColorFactor[first]!
      : 1,
  );
  const normalByte = (p: number, dataLength: number) =>
    Math.round(Math.min(1, Math.max(-1, normals[p]! / dataLength)) * 127);
  const colorByte = (i: number, first: number) =>
    clampedByte(
      (first < colorComponents
        ? (palette?.[i * colorComponents + first] ?? 1)
        : 1) * factors[first]!,
    );
  const vertices = new Uint8Array(count * MESH_VERTEX_STRIDE);
  const floats = LITTLE_ENDIAN ? new Float32Array(vertices.buffer) : undefined;
  const portable = floats ? undefined : new DataView(vertices.buffer);
  const signed = new Int8Array(vertices.buffer);
  for (let i = 0; i < count; i++) {
    const offset = i * MESH_VERTEX_STRIDE;
    const position = i * 3;
    const length =
      Math.hypot(
        normals[position]!,
        normals[position + 1]!,
        normals[position + 2]!,
      ) || 1;
    if (floats) {
      const start = i * VERTEX_STRIDE;
      floats[start] = vertexPositions[position]!;
      floats[start + 1] = vertexPositions[position + 1]!;
      floats[start + 2] = vertexPositions[position + 2]!;
      floats[start + 4] = uvs?.[i * 2] ?? 0;
      floats[start + 5] = uvs?.[i * 2 + 1] ?? 0;
    } else {
      for (let axis = 0; axis < 3; axis++)
        portable!.setFloat32(
          offset + axis * 4,
          vertexPositions[position + axis]!,
          true,
        );
      for (let axis = 0; axis < 2; axis++)
        portable!.setFloat32(
          offset + 16 + axis * 4,
          uvs?.[i * 2 + axis] ?? 0,
          true,
        );
    }
    for (let axis = 0; axis < 3; axis++)
      signed[offset + 12 + axis] = normalByte(position + axis, length);
    for (let channel = 0; channel < 4; channel++)
      vertices[offset + 24 + channel] = colorByte(i, channel);
  }
  return {
    vertices,
    indices,
    material: mesh.material,
    vertexColors: !!mesh.colors,
    bounds: positionBounds(vertexPositions, mesh.origin ?? origin),
    ...(mesh.origin ? { origin: mesh.origin } : {}),
  };
};

const alphaChannel = (pixelColor: Uint8Array, pixelData: number) => {
  const alpha = new Uint8Array(pixelData);
  for (let i = 0; i < pixelData; i += 1) alpha[i] = pixelColor[i * 4 + 3]!;
  return alpha;
};

const pickData = ({
  origin,
  positions,
  indices,
  uvs,
  material,
  colors,
  features,
}: DecodedMeshPrimitive): SubmittedMeshPrimitive => {
  const geometry = {
    doubleSided: material.raw.doubleSided,
    positions,
    indices,
    ...(origin ? { origin } : {}),
    ...(features ? { features } : {}),
  };
  if (material.raw.alphaMode !== "MASK") return geometry;
  const source = material.baseColorTexture;
  const mask = {
    cutoff: material.raw.alphaCutoff,
    factorAlpha: colors ? 1 : material.baseColorFactor[3],
    vertexColors: colors?.map((value, index) =>
      index % 4 === 3 ? value * material.baseColorFactor[3] : value,
    ),
  };
  if (source?.kind === "compressed")
    return { ...geometry, alphaMask: { ...mask, kind: "unknown" } };
  const texture = source && {
    width: source.width,
    height: source.height,
    sampler: source.sampler,
    alpha: alphaChannel(source.rgba, source.width * source.height),
  };
  return {
    ...geometry,
    uvs: texture ? uvs : undefined,
    alphaMask: { ...mask, kind: "known", texture },
  };
};

const classSize = (dimension: number) => 2 ** Math.ceil(Math.log2(dimension));

const resampleSize = (material: DecodedMaterial) => {
  const texture = material.baseColorTexture;
  if (
    texture?.kind !== "rgba" ||
    material.raw.alphaMode !== "OPAQUE" ||
    texture.sampler.magFilter !== 9729 ||
    ![9729, 9985, 9987].includes(texture.sampler.minFilter) ||
    Math.min(texture.width, texture.height) < 32
  )
    return;
  const width = classSize(texture.width);
  const height = classSize(texture.height);
  if (
    (width === texture.width && height === texture.height) ||
    width > 1.25 * texture.width ||
    height > 1.25 * texture.height ||
    Math.max(width, height) > 1024
  )
    return;
  return { texture, width, height };
};

const resample = (
  source: DecodedRgbaTexture,
  width: number,
  height: number,
): DecodedRgbaTexture => {
  const sourceWidth = source.width;
  const sourceHeight = source.height;
  const rgba = new Uint8Array(width * height * 4);
  const edge = (i: number, size: number, wrap: number) =>
    wrap === 10497 ? (i + size) % size : Math.min(size - 1, Math.max(0, i));
  for (let y = 0; y < height; y += 1) {
    const sy = ((y + 0.5) * sourceHeight) / height - 0.5;
    const top = Math.floor(sy);
    const ty = sy - top;
    const row0 = edge(top, sourceHeight, source.sampler.wrapT) * sourceWidth;
    const row1 =
      edge(top + 1, sourceHeight, source.sampler.wrapT) * sourceWidth;
    for (let x = 0; x < width; x += 1) {
      const sx = ((x + 0.5) * sourceWidth) / width - 0.5;
      const left = Math.floor(sx);
      const tx = sx - left;
      const column0 = edge(left, sourceWidth, source.sampler.wrapS);
      const column1 = edge(left + 1, sourceWidth, source.sampler.wrapS);
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const northwest = source.rgba[(row0 + column0) * 4 + c]!;
        const northeast = source.rgba[(row0 + column1) * 4 + c]!;
        const southwest = source.rgba[(row1 + column0) * 4 + c]!;
        const southeast = source.rgba[(row1 + column1) * 4 + c]!;
        const north = northwest + tx * (northeast - northwest);
        const south = southwest + tx * (southeast - southwest);
        rgba[i + c] = Math.round(north + ty * (south - north));
      }
      rgba[i + 3] = 255;
    }
  }
  return { ...source, width, height, rgba };
};

export const meshTexturePreparationBytes = (
  meshes: readonly DecodedMeshPrimitive[],
) => {
  const textures = new Map<DecodedRgbaTexture, number>();
  for (const { material } of meshes) {
    const size = resampleSize(material);
    if (size) textures.set(size.texture, size.width * size.height * 4);
  }
  return [...textures.values()].reduce((total, bytes) => total + bytes, 0);
};

export const packMeshPages = (
  meshes: readonly DecodedMeshPrimitive[],
  origin: [number, number, number],
  tile: { readonly id: string; readonly depth: number },
): MeshTilePages => {
  const textures = new Map<DecodedTexture, DecodedRgbaTexture>();
  return {
    ...tile,
    origin,
    primitives: meshes.map((mesh) => {
      const packed = packPrimitive(mesh, origin);
      const size = resampleSize(packed.material);
      if (!size) return packed;
      const baseColorTexture =
        textures.get(size.texture) ??
        resample(size.texture, size.width, size.height);
      textures.set(size.texture, baseColorTexture);
      return { ...packed, material: { ...packed.material, baseColorTexture } };
    }),
    pick: { id: tile.id, origin, primitives: meshes.map(pickData) },
  };
};

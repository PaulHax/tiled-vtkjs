import type { Vec3 } from "../core/geometry";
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

const normalsFor = (positions: Float32Array, indices: Uint32Array) => {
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
    for (const p of [a, b, c]) {
      normals[p] = normals[p]! + nx;
      normals[p + 1] = normals[p + 1]! + ny;
      normals[p + 2] = normals[p + 2]! + nz;
    }
  }
  return normals;
};

const pack = (mesh: DecodedMeshPrimitive): MeshPagePrimitive => {
  const count = mesh.positions.length / 3;
  const source = mesh.indices;
  const indices =
    source instanceof Uint32Array && source.buffer instanceof ArrayBuffer
      ? new Uint32Array(source.buffer, source.byteOffset, source.length)
      : source
        ? Uint32Array.from(source)
        : Uint32Array.from({ length: count }, (_, index) => index);
  const normals = mesh.normals ?? normalsFor(mesh.positions, indices);
  const vertices = new Uint8Array(count * MESH_VERTEX_STRIDE);
  const packed = new DataView(vertices.buffer);
  const colorComponents = (mesh.colors?.length ?? 0) / count;
  for (let i = 0; i < count; i += 1) {
    const offset = i * MESH_VERTEX_STRIDE;
    const p = i * 3;
    const x = normals[p]!;
    const y = normals[p + 1]!;
    const z = normals[p + 2]!;
    const length = Math.hypot(x, y, z) || 1;
    for (let a = 0; a < 3; a += 1) {
      packed.setFloat32(offset + a * 4, mesh.positions[p + a]!, true);
      packed.setInt8(
        offset + 12 + a,
        Math.round(Math.min(1, Math.max(-1, normals[p + a]! / length)) * 127),
      );
    }
    for (let a = 0; a < 2; a += 1) {
      const uv = mesh.uvs?.[i * 2 + a] ?? 0;
      packed.setFloat32(offset + 16 + a * 4, uv, true);
    }
    for (let a = 0; a < 4; a += 1) {
      const color =
        a < colorComponents ? (mesh.colors?.[i * colorComponents + a] ?? 1) : 1;
      const fixedAlpha = a === 3 && mesh.material.raw.alphaMode === "OPAQUE";
      const factor =
        mesh.colors && !fixedAlpha ? mesh.material.baseColorFactor[a]! : 1;
      packed.setUint8(offset + 24 + a, clampedByte(color * factor));
    }
  }
  return {
    vertices,
    indices,
    material: mesh.material,
    vertexColors: !!mesh.colors,
    ...(mesh.origin ? { origin: mesh.origin } : {}),
  };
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
    alpha: Uint8Array.from(
      { length: source.width * source.height },
      (_, i) => source.rgba[i * 4 + 3]!,
    ),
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
      const packed = pack(mesh);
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

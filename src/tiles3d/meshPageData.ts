import type { Vec3 } from "../core/geometry";
import type { SubmittedMeshTile, SubmittedMeshPrimitive } from "./meshPicking";
import type { DecodedMaterial, DecodedMeshPrimitive } from "./decode/types";

export const MESH_VERTEX_STRIDE = 28;

export type MeshPagePrimitive = {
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
  const indices = mesh.indices
    ? Uint32Array.from(mesh.indices)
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
  };
};

const pickData = ({
  positions,
  indices,
  uvs,
  material,
  colors,
}: DecodedMeshPrimitive): SubmittedMeshPrimitive => {
  const geometry = { positions, indices, uvs };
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
  return { ...geometry, alphaMask: { ...mask, kind: "known", texture } };
};

export const packMeshPages = (
  meshes: readonly DecodedMeshPrimitive[],
  origin: [number, number, number],
  tile: { readonly id: string; readonly depth: number },
): MeshTilePages => ({
  ...tile,
  origin,
  primitives: meshes.map(pack),
  pick: { id: tile.id, origin, primitives: meshes.map(pickData) },
});

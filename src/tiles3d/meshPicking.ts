/** Renderer-neutral ray/triangle picking over the exact submitted draw set. */

import {
  containsScenePixel,
  projectedBoundsCssPx,
  rayNearDepth,
  rayThroughCssPixel,
  usableSceneCamera,
  type SceneCamera,
  type Ray,
} from "../core/sceneCamera";
import { IDENTITY, transformPoint, type Mat16 } from "../core/mat4";
import type { MemberPickResult } from "../core/streamedMember";
import type { Bounds, Vec3 } from "../core/geometry";
import { triangleHit } from "../core/rayTriangle";
import { scenePoint as makeScenePoint } from "../core/frames";
import type { DecodedMeshPrimitive, SerializableSampler } from "./decode";
import { pickVertexFeature } from "./featureMetadata";

type AlphaMask = Readonly<{
  width: number;
  height: number;
  alpha: Uint8Array;
  sampler: SerializableSampler;
}>;

export type SubmittedMeshPrimitive = Pick<
  DecodedMeshPrimitive,
  "positions" | "indices" | "uvs" | "features"
> & {
  readonly origin?: Vec3;
  readonly doubleSided: boolean;
  readonly alphaMask?: {
    readonly factorAlpha: number;
    readonly cutoff: number;
    /** The VTK color array, with the base-color factor already applied. */
    readonly vertexColors?: Float32Array;
  } & (
    | { readonly kind: "known"; readonly texture?: AlphaMask }
    | { readonly kind: "unknown" }
  );
};

/** Triangles a primitive draws: indexed triples, or consecutive vertex triples. */
const numTriangles = (
  primitive: Pick<DecodedMeshPrimitive, "positions" | "indices">,
): number =>
  Math.floor((primitive.indices?.length ?? primitive.positions.length / 3) / 3);

/** The vertex one corner of a triangle names. */
const readVertex = (
  primitive: Pick<DecodedMeshPrimitive, "indices">,
  triangle: number,
  corner: number,
): number =>
  primitive.indices?.[triangle * 3 + corner] ?? triangle * 3 + corner;

// Contiguous ranges preserve draw order. Spatial locality improves rejection
// but is not required. Each block stores six extrema from the Float32 vertices.
const blockSize = 64;
const pickBlocks = new WeakMap<SubmittedMeshPrimitive, Float32Array>();

const triangleBounds = (primitive: SubmittedMeshPrimitive): Float32Array => {
  const cached = pickBlocks.get(primitive);
  if (cached) return cached;
  const count = numTriangles(primitive);
  const blocks = new Float32Array(6 * Math.ceil(count / blockSize));
  const { positions, indices } = primitive;
  for (let start = 0; start < count; start += blockSize) {
    const end = Math.min(start + blockSize, count);
    const base = 6 * (start / blockSize);
    blocks.fill(Infinity, base, base + 3);
    blocks.fill(-Infinity, base + 3, base + 6);
    for (let i = start * 3; i < end * 3; i++) {
      const offset = (indices?.[i] ?? i) * 3;
      for (let axis = 0; axis < 3; axis++) {
        const value = positions[offset + axis]!;
        const j = base + axis;
        blocks[j] = Math.min(blocks[j]!, value);
        blocks[j + 3] = Math.max(blocks[j + 3]!, value);
      }
    }
  }
  pickBlocks.set(primitive, blocks);
  return blocks;
};

const intersectsBlock = (
  blocks: Float32Array,
  base: number,
  origin: Vec3,
  ray: Ray,
  maximumDepth: number,
): boolean => {
  let near = 0;
  let far = maximumDepth;
  for (let axis = 0; axis < 3; axis++) {
    // Add the live origin exactly as localPoint does before subtracting the
    // ray origin. Reordering these operations can exclude a shared edge.
    const low = origin[axis]! + blocks[base + axis]!;
    const high = origin[axis]! + blocks[base + axis + 3]!;
    const from = ray.origin[axis]!;
    const direction = ray.direction[axis]!;
    const pad =
      1e-8 +
      8 *
        Number.EPSILON *
        Math.max(Math.abs(low), Math.abs(high), Math.abs(from));
    const min = low - from - pad;
    const max = high - from + pad;
    if (direction === 0) {
      if (min > 0 || max < 0) return false;
      continue;
    }
    const a = min / direction;
    const b = max / direction;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) return false;
  }
  return true;
};

export type SubmittedMeshTile = {
  readonly id: string;
  readonly origin: readonly [number, number, number];
  readonly primitives: readonly SubmittedMeshPrimitive[];
  readonly bounds?: Bounds;
};

/**
 * Where the member's geometry sits, in the two frames that differ.
 *
 * `drawn` is what the renderer paints: it carries vertical exaggeration, so
 * it is the only frame in which a screen ray means anything. `scene` is the
 * canonical scene coordinates the rest of the app reasons in: the same placement
 * without exaggeration. Picking happens in `drawn` and reports in `scene`, so
 * an exaggerated z never reaches a point the host stores.
 */
type PlacedMesh = {
  readonly drawn: Mat16 | null;
  readonly scene: Mat16 | null;
};

/** Tile-local vertex lifted into the member's unplaced coordinate frame. */
const localPoint = (
  origin: readonly [number, number, number],
  positions: Float32Array,
  vertexIndex: number,
): Vec3 => [
  origin[0] + positions[vertexIndex * 3]!,
  origin[1] + positions[vertexIndex * 3 + 1]!,
  origin[2] + positions[vertexIndex * 3 + 2]!,
];

const wrapped = (value: number, size: number, mode: number): number => {
  if (mode === 10497) return ((value % size) + size) % size;
  if (mode === 33648) {
    const period = size * 2;
    const repeated = ((value % period) + period) % period;
    return repeated < size ? repeated : period - repeated - 1;
  }
  return Math.min(size - 1, Math.max(0, value));
};

const textureAlpha = (texture: AlphaMask, u: number, v: number): number => {
  const read = (x: number, y: number): number =>
    texture.alpha[
      wrapped(y, texture.height, texture.sampler.wrapT) * texture.width +
        wrapped(x, texture.width, texture.sampler.wrapS)
    ]! / 255;
  if (texture.sampler.magFilter === 9728) {
    return read(Math.floor(u * texture.width), Math.floor(v * texture.height));
  }
  const x = u * texture.width - 0.5;
  const y = v * texture.height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = x - x0;
  const ty = y - y0;
  return (
    read(x0, y0) * (1 - tx) * (1 - ty) +
    read(x0 + 1, y0) * tx * (1 - ty) +
    read(x0, y0 + 1) * (1 - tx) * ty +
    read(x0 + 1, y0 + 1) * tx * ty
  );
};

/** vtkScalarsToColors DIRECT_SCALARS rounds floating RGBA to bytes before
 * the rasterizer interpolates them. Match that order at the picked triangle.
 */
const submittedVertexAlpha = (colors: Float32Array, vertex: number): number =>
  Math.floor(Math.min(1, Math.max(0, colors[vertex * 4 + 3]!)) * 255 + 0.5) /
  255;

const alphaAtHit = (
  primitive: SubmittedMeshPrimitive,
  triangle: number,
  barycentricU: number,
  barycentricV: number,
): "opaque" | "transparent" | "unknown" => {
  const mask = primitive.alphaMask;
  if (!mask) return "opaque";
  let alpha = mask.factorAlpha;
  const ia = readVertex(primitive, triangle, 0);
  const ib = readVertex(primitive, triangle, 1);
  const ic = readVertex(primitive, triangle, 2);
  const weightA = 1 - barycentricU - barycentricV;
  if (mask.vertexColors) {
    alpha *=
      submittedVertexAlpha(mask.vertexColors, ia) * weightA +
      submittedVertexAlpha(mask.vertexColors, ib) * barycentricU +
      submittedVertexAlpha(mask.vertexColors, ic) * barycentricV;
  }
  // Texture alpha is in [0, 1], so it cannot restore a known MASK hole.
  if (alpha >= 0 && alpha < mask.cutoff) return "transparent";
  if (mask.kind === "unknown") return "unknown";
  if (mask.texture && primitive.uvs) {
    const u =
      primitive.uvs[ia * 2]! * weightA +
      primitive.uvs[ib * 2]! * barycentricU +
      primitive.uvs[ic * 2]! * barycentricV;
    const v =
      primitive.uvs[ia * 2 + 1]! * weightA +
      primitive.uvs[ib * 2 + 1]! * barycentricU +
      primitive.uvs[ic * 2 + 1]! * barycentricV;
    alpha *= textureAlpha(mask.texture, u, v);
  }
  return alpha < mask.cutoff ? "transparent" : "opaque";
};

const projectedBoundsContain = (
  view: SceneCamera,
  cssX: number,
  cssY: number,
  bounds: Bounds | undefined,
  matrix: Mat16,
): boolean => {
  if (!bounds) return true;
  const aabb = projectedBoundsCssPx(view, bounds, matrix);
  if (!aabb) return true;
  const [left, top, width, height] = aabb;
  return (
    cssX >= left && cssX <= left + width && cssY >= top && cssY <= top + height
  );
};

export const pickSubmittedTriangles = (
  view: SceneCamera,
  cssX: number,
  cssY: number,
  tiles: readonly SubmittedMeshTile[],
  placement: PlacedMesh | null = null,
  faces: "material" | "both" = "material",
): MemberPickResult | undefined => {
  if (!usableSceneCamera(view) || !containsScenePixel(view, cssX, cssY))
    return undefined;
  const ray = rayThroughCssPixel(view, cssX, cssY);
  const minimumDepth = rayNearDepth(view, ray);
  const maximumDepth = view.far ?? Infinity;
  const drawnMatrix = placement?.drawn ?? IDENTITY;
  // A null `scene` means an identity scene placement, NOT "same as drawn":
  // coalescing the two would silently restore the exaggerated point.
  const sceneMatrix = placement?.scene ?? IDENTITY;
  let bestDepth = Number.POSITIVE_INFINITY;
  let nearestUnknownDepth = Number.POSITIVE_INFINITY;
  // The winning triangle in the member's unplaced frame, plus where on it the
  // ray landed. Kept so the hit can be reported in scene space even though it
  // had to be found in drawn space.
  let bestLocal: {
    a: Vec3;
    b: Vec3;
    c: Vec3;
    u: number;
    v: number;
    featureSets?: SubmittedMeshPrimitive["features"];
    featureVertex: number;
  } | null = null;
  for (const tile of tiles) {
    if (!projectedBoundsContain(view, cssX, cssY, tile.bounds, drawnMatrix))
      continue;
    for (const primitive of tile.primitives) {
      const origin = primitive.origin ?? tile.origin;
      const availableVertices = Math.floor(primitive.positions.length / 3);
      const triangles = numTriangles(primitive);
      const cullBackfaces = faces === "material" && !primitive.doubleSided;
      const blocks =
        drawnMatrix === IDENTITY && triangles > blockSize
          ? triangleBounds(primitive)
          : undefined;
      for (let triangle = 0; triangle < triangles; triangle += 1) {
        if (
          blocks &&
          triangle % blockSize === 0 &&
          !intersectsBlock(
            blocks,
            6 * (triangle / blockSize),
            origin,
            ray,
            maximumDepth,
          )
        ) {
          triangle += blockSize - 1;
          continue;
        }
        const ia = readVertex(primitive, triangle, 0);
        const ib = readVertex(primitive, triangle, 1);
        const ic = readVertex(primitive, triangle, 2);
        if (
          ia < 0 ||
          ib < 0 ||
          ic < 0 ||
          ia >= availableVertices ||
          ib >= availableVertices ||
          ic >= availableVertices
        ) {
          continue;
        }
        const a = localPoint(origin, primitive.positions, ia);
        const b = localPoint(origin, primitive.positions, ib);
        const c = localPoint(origin, primitive.positions, ic);
        const hit = triangleHit(
          ray.origin,
          ray.direction,
          transformPoint(drawnMatrix, a),
          transformPoint(drawnMatrix, b),
          transformPoint(drawnMatrix, c),
          cullBackfaces,
        );
        if (!hit || hit.depth < minimumDepth || hit.depth > maximumDepth)
          continue;
        const alpha = alphaAtHit(primitive, triangle, hit.u, hit.v);
        if (alpha === "transparent") continue;
        if (alpha === "unknown") {
          nearestUnknownDepth = Math.min(nearestUnknownDepth, hit.depth);
          continue;
        }
        if (hit.depth < bestDepth) {
          bestDepth = hit.depth;
          const weightA = 1 - hit.u - hit.v;
          const featureVertex =
            weightA >= hit.u && weightA >= hit.v
              ? ia
              : hit.u >= hit.v
                ? ib
                : ic;
          bestLocal = {
            a,
            b,
            c,
            u: hit.u,
            v: hit.v,
            featureSets: primitive.features,
            featureVertex,
          };
        }
      }
    }
  }
  // Compressed MASK alpha is not CPU-readable. If it is in front of the first
  // certain hit, report unavailable rather than inventing either a hit or a
  // clear path through an unknown texel.
  if (nearestUnknownDepth < bestDepth) return undefined;
  if (!Number.isFinite(bestDepth) || bestLocal === null) {
    return { status: "miss" };
  }
  const { a, b, c, u, v, featureSets, featureVertex } = bestLocal;
  const feature = pickVertexFeature(featureSets, featureVertex);
  const scenePoint = transformPoint(sceneMatrix, [
    a[0] + u * (b[0] - a[0]) + v * (c[0] - a[0]),
    a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]),
    a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]),
  ]);
  return {
    status: "hit",
    rayDepth: bestDepth,
    scenePoint: makeScenePoint(scenePoint[0], scenePoint[1], scenePoint[2]),
    distancePx: 0,
    ...(feature ? { feature } : {}),
  };
};

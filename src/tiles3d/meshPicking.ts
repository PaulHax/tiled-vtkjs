/** Renderer-neutral ray/triangle picking over the exact submitted draw set. */

import {
  cursorRay,
  projectedBoundsAabbCssPx,
  projectPointToCssPx,
} from "../core/camera";
import { isSceneCamera, type SelectionCamera } from "../core/selectionCamera";
import {
  containsScenePixel,
  projectToCssPx,
  rayNearDepth,
  rayThroughCssPixel,
} from "../core/sceneCamera";
import { IDENTITY, transformPoint, type Mat16 } from "../core/mat4";
import {
  occlusionFromPick,
  type MemberPickResult,
  type OcclusionResult,
} from "../core/streamedMember";
import type { Bounds, Vec3 } from "../core/geometry";
import { triangleHit } from "../core/rayTriangle";
import { scenePoint as makeScenePoint } from "../core/frames";
import type { DecodedMeshPrimitive, SerializableSampler } from "./decode";

export type PickAlphaTexture = {
  readonly width: number;
  readonly height: number;
  readonly alpha: Uint8Array;
  readonly sampler: SerializableSampler;
};

export type SubmittedMeshPrimitive = Pick<
  DecodedMeshPrimitive,
  "positions" | "indices" | "uvs"
> & {
  readonly alphaMask?: {
    readonly factorAlpha: number;
    readonly cutoff: number;
    /** The VTK color array, with the base-color factor already applied. */
    readonly vertexColors?: Float32Array;
  } & (
    | { readonly kind: "known"; readonly texture?: PickAlphaTexture }
    | { readonly kind: "unknown" }
  );
};

/** Triangles a primitive draws: indexed triples, or consecutive vertex triples. */
export const triangleCount = (
  primitive: Pick<DecodedMeshPrimitive, "positions" | "indices">,
): number =>
  Math.floor((primitive.indices?.length ?? primitive.positions.length / 3) / 3);

/** The vertex one corner of a triangle names. */
export const vertexAt = (
  primitive: Pick<DecodedMeshPrimitive, "indices">,
  triangle: number,
  corner: number,
): number =>
  primitive.indices?.[triangle * 3 + corner] ?? triangle * 3 + corner;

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
export type MeshPlacement = {
  readonly drawn: Mat16 | null;
  readonly scene: Mat16 | null;
};

export type MeshPickSet = {
  replaceDrawn(tiles: readonly SubmittedMeshTile[]): void;
  setPlacement(placement: MeshPlacement | null): void;
  pick(
    view: SelectionCamera,
    cssX: number,
    cssY: number,
  ): MemberPickResult | null;
  occlusionDepth(
    view: SelectionCamera,
    cssX: number,
    cssY: number,
  ): OcclusionResult | null;
  dispose(): void;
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

const textureAlpha = (
  texture: PickAlphaTexture,
  u: number,
  v: number,
): number => {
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
  const ia = vertexAt(primitive, triangle, 0);
  const ib = vertexAt(primitive, triangle, 1);
  const ic = vertexAt(primitive, triangle, 2);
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
  view: SelectionCamera,
  cssX: number,
  cssY: number,
  bounds: Bounds | undefined,
  matrix: Mat16,
): boolean => {
  if (!bounds) return true;
  if (isSceneCamera(view)) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const x of [bounds.min[0], bounds.max[0]]) {
      for (const y of [bounds.min[1], bounds.max[1]]) {
        for (const z of [bounds.min[2], bounds.max[2]]) {
          const projected = projectToCssPx(
            view,
            transformPoint(matrix, [x, y, z]),
          );
          if (!projected) return true;
          minX = Math.min(minX, projected[0]);
          minY = Math.min(minY, projected[1]);
          maxX = Math.max(maxX, projected[0]);
          maxY = Math.max(maxY, projected[1]);
        }
      }
    }
    return cssX >= minX && cssX <= maxX && cssY >= minY && cssY <= maxY;
  }
  const aabb = projectedBoundsAabbCssPx(
    view.viewProj,
    bounds,
    view.viewportWidthCssPx,
    view.viewportHeightCssPx,
    matrix,
  );
  if (aabb === null) return true;
  return (
    cssX >= aabb.minXCssPx &&
    cssX <= aabb.maxXCssPx &&
    cssY >= aabb.minYCssPx &&
    cssY <= aabb.maxYCssPx
  );
};

export const pickSubmittedTriangles = (
  view: SelectionCamera,
  cssX: number,
  cssY: number,
  tiles: readonly SubmittedMeshTile[],
  placement: MeshPlacement | null = null,
): MemberPickResult | null => {
  const calibrated = isSceneCamera(view);
  if (calibrated && !containsScenePixel(view, cssX, cssY)) return null;
  const ray = calibrated
    ? rayThroughCssPixel(view, cssX, cssY)
    : cursorRay(
        view.viewProj,
        cssX,
        cssY,
        view.viewportWidthCssPx,
        view.viewportHeightCssPx,
      );
  if (!ray) return null;
  const minimumDepth = calibrated ? rayNearDepth(view, ray) : 0;
  const drawnMatrix = placement?.drawn ?? IDENTITY;
  // A null `scene` means an identity scene placement, NOT "same as drawn":
  // coalescing the two would silently restore the exaggerated point.
  const sceneMatrix = placement?.scene ?? IDENTITY;
  let bestDepth = Number.POSITIVE_INFINITY;
  let nearestUnknownDepth = Number.POSITIVE_INFINITY;
  // The winning triangle in the member's unplaced frame, plus where on it the
  // ray landed. Kept so the hit can be reported in scene space even though it
  // had to be found in drawn space.
  let bestLocal: { a: Vec3; b: Vec3; c: Vec3; u: number; v: number } | null =
    null;
  for (const tile of tiles) {
    if (!projectedBoundsContain(view, cssX, cssY, tile.bounds, drawnMatrix))
      continue;
    for (const primitive of tile.primitives) {
      const availableVertices = Math.floor(primitive.positions.length / 3);
      const triangles = triangleCount(primitive);
      for (let triangle = 0; triangle < triangles; triangle += 1) {
        const ia = vertexAt(primitive, triangle, 0);
        const ib = vertexAt(primitive, triangle, 1);
        const ic = vertexAt(primitive, triangle, 2);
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
        const a = localPoint(tile.origin, primitive.positions, ia);
        const b = localPoint(tile.origin, primitive.positions, ib);
        const c = localPoint(tile.origin, primitive.positions, ic);
        const hit = triangleHit(
          ray.origin,
          ray.direction,
          transformPoint(drawnMatrix, a),
          transformPoint(drawnMatrix, b),
          transformPoint(drawnMatrix, c),
        );
        if (!hit || hit.depth < minimumDepth) continue;
        const alpha = alphaAtHit(primitive, triangle, hit.u, hit.v);
        if (alpha === "transparent") continue;
        if (alpha === "unknown") {
          nearestUnknownDepth = Math.min(nearestUnknownDepth, hit.depth);
          continue;
        }
        if (hit.depth < bestDepth) {
          bestDepth = hit.depth;
          bestLocal = { a, b, c, u: hit.u, v: hit.v };
        }
      }
    }
  }
  // Compressed MASK alpha is not CPU-readable. If it is in front of the first
  // certain hit, report unavailable rather than inventing either a hit or a
  // clear path through an unknown texel.
  if (nearestUnknownDepth < bestDepth) return null;
  if (!Number.isFinite(bestDepth) || bestLocal === null) {
    return { status: "miss" };
  }
  let distancePx = 0;
  if (!calibrated) {
    const drawnPoint: Vec3 = [
      ray.origin[0] + ray.direction[0] * bestDepth,
      ray.origin[1] + ray.direction[1] * bestDepth,
      ray.origin[2] + ray.direction[2] * bestDepth,
    ];
    const projected = projectPointToCssPx(
      view.viewProj,
      drawnPoint,
      view.viewportWidthCssPx,
      view.viewportHeightCssPx,
    );
    if (
      !projected ||
      !Number.isFinite(projected.ndcZ) ||
      projected.ndcZ < -1 ||
      projected.ndcZ > 1
    ) {
      return { status: "miss" };
    }
    distancePx = Math.hypot(projected.xCssPx - cssX, projected.yCssPx - cssY);
  }
  const { a, b, c, u, v } = bestLocal;
  const scenePoint = transformPoint(sceneMatrix, [
    a[0] + u * (b[0] - a[0]) + v * (c[0] - a[0]),
    a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]),
    a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]),
  ]);
  return {
    status: "hit",
    rayDepth: bestDepth,
    scenePoint: makeScenePoint(scenePoint[0], scenePoint[1], scenePoint[2]),
    distancePx,
  };
};

export const createMeshPickSet = (): MeshPickSet => {
  let drawn: readonly SubmittedMeshTile[] = [];
  let placement: MeshPlacement | null = null;
  let disposed = false;
  return {
    replaceDrawn(tiles) {
      if (!disposed) drawn = [...tiles];
    },
    setPlacement(next) {
      if (disposed) return;
      placement =
        next === null
          ? null
          : {
              drawn:
                next.drawn === null ? null : (Array.from(next.drawn) as Mat16),
              scene:
                next.scene === null ? null : (Array.from(next.scene) as Mat16),
            };
    },
    pick(view, cssX, cssY) {
      return disposed
        ? null
        : pickSubmittedTriangles(view, cssX, cssY, drawn, placement);
    },
    occlusionDepth(view, cssX, cssY) {
      return occlusionFromPick(
        disposed
          ? null
          : pickSubmittedTriangles(view, cssX, cssY, drawn, placement),
      );
    },
    dispose() {
      disposed = true;
      drawn = [];
      placement = null;
    },
  };
};

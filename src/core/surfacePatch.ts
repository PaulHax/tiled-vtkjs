import { geodeticNormal, geodeticToEcef, WGS84_A } from "./ellipsoid";
import type { Vec3 } from "./geometry";
import { occludeeFromPositions, type Occludee } from "./horizon";
import { orientedBoxOfPoints, type OrientedBox } from "./orientedBox";
import {
  ecefDirectionToScene,
  ecefToScene,
  type SceneFrame,
} from "./sceneFrame";
import { mercatorYToLatitude, tileRectangle, type TileId } from "./webMercator";

/** Ellipsoidal height in meters at a longitude and latitude in radians. */
export type HeightSampler = (
  longitude: number,
  latitude: number,
) => number | undefined;

export type PatchErrors = {
  /** The source's own error at this level. */
  readonly data: number;
  /** How far the grid's chords fall below the ellipsoid between vertices. */
  readonly chordSag: number;
  /** One f32 step at the patch's half extent, covering vertex and offset rounding. */
  readonly precision: number;
};

/**
 * One drawable quadtree patch. The grid has `segments` cells per side inside
 * the tile plus a one-vertex ring around it. Ring vertices on an ordinary edge
 * drop below the edge as a skirt. On the world's north or south edge they move
 * to the pole instead, so the same ring closes the polar cap. Their `v`
 * coordinate falls outside [0, 1] there, which marks cap fragments and, once
 * clamped, stretches the edge row of imagery over the cap.
 */
export type SurfacePatch = {
  readonly tile: TileId;
  readonly segments: number;
  /** Scene-frame origin in doubles. Vertex offsets are relative to it. */
  readonly origin: Vec3;
  /** Packed xyzw f32 offsets from `origin`, `(segments + 3)^2` vertices. */
  readonly offsets: Float32Array;
  /** Packed uv; v runs from the tile's north edge (0) to its south edge (1). */
  readonly uvs: Float32Array;
  /** Packed xyz scene positions in doubles, ring included. */
  readonly scenePositions: Float64Array;
  /** Drawn coordinates when exaggeration displaces the canonical grid. */
  readonly renderedPositions?: Float64Array;
  /** Present when the interior height grid contains gaps. */
  readonly validHeights?: Uint8Array;
  /** Bounds of everything drawn, skirts and caps included. */
  readonly bounds: OrientedBox;
  /** Bounds of the surface alone, used for distance. */
  readonly surfaceBounds: OrientedBox;
  readonly occludee: Occludee | undefined;
  readonly errors: PatchErrors;
  readonly geometricError: number;
};

export type HeightExaggeration = {
  readonly scale: number;
  readonly relativeHeight: number;
};

export const exaggerateHeight = (
  height: number,
  exaggeration?: HeightExaggeration,
) =>
  exaggeration
    ? (height - exaggeration.relativeHeight) * exaggeration.scale +
      exaggeration.relativeHeight
    : height;

export type PatchOptions = {
  readonly segments?: number;
  readonly height?: HeightSampler;
  readonly dataError?: number;
  readonly exaggeration?: HeightExaggeration;
  /** Lowest nearby surface elevation that can act as a horizon occluder. */
  readonly horizonMinimumHeight?: number;
};

export const DEFAULT_SEGMENTS = 32;
export const CAP_V = -1;

/** One f32 step at magnitude `x`. */
export const f32Step = (x: number): number =>
  x > 0 ? 2 ** (Math.floor(Math.log2(x)) - 23) : 0;

export const chordSag = (angle: number): number =>
  WGS84_A * (1 - Math.cos(angle / 2));

const clampIndex = (i: number, n: number) => Math.min(n + 1, Math.max(1, i));

export const tessellatePatch = (
  frame: SceneFrame,
  tile: TileId,
  options: PatchOptions = {},
): SurfacePatch => {
  const segments = options.segments ?? DEFAULT_SEGMENTS;
  if (!Number.isInteger(segments) || segments < 2 || segments % 2) {
    throw new RangeError("segments must be an even integer of at least 2");
  }
  const height = options.height ?? (() => 0);
  const dataError = options.dataError ?? 0;
  const exaggeration = options.exaggeration;
  if (
    exaggeration &&
    (!Number.isFinite(exaggeration.scale) ||
      exaggeration.scale < 0 ||
      !Number.isFinite(exaggeration.relativeHeight))
  ) {
    throw new RangeError("Invalid height exaggeration");
  }
  const rect = tileRectangle(tile);
  const n = segments;
  const side = n + 3;
  const worldRows = 2 ** tile.z;

  const latitudes = Array.from({ length: n + 1 }, (_, j) =>
    mercatorYToLatitude((tile.y + j / n) / worldRows),
  );
  let maxRowAngle = 0;
  for (let j = 0; j < n; j += 1) {
    maxRowAngle = Math.max(maxRowAngle, latitudes[j]! - latitudes[j + 1]!);
  }
  const sag = chordSag(Math.max((rect.east - rect.west) / n, maxRowAngle));
  const longitudeAt = (i: number) =>
    rect.west + ((i - 1) / n) * (rect.east - rect.west);

  const surfaceHeights = new Float64Array((n + 1) * (n + 1));
  let validHeights: Uint8Array | undefined;
  for (let j = 0; j <= n; j += 1) {
    for (let i = 0; i <= n; i += 1) {
      const index = j * (n + 1) + i;
      const sample = height(longitudeAt(i + 1), latitudes[j]!);
      if (sample !== undefined && Number.isFinite(sample)) {
        surfaceHeights[index] = sample;
      } else {
        validHeights ??= new Uint8Array(surfaceHeights.length).fill(1);
        validHeights[index] = 0;
      }
    }
  }
  const heightIndex = (i: number, j: number) =>
    (clampIndex(j, n) - 1) * (n + 1) + clampIndex(i, n) - 1;

  // The skirt only has to hide gaps between neighbors whose errors differ, so
  // it scales with this level's error, as in CesiumJS.
  const skirtDepth = Math.min(1000, 4 * Math.max(dataError, sag, 0.01));
  const ecef = new Float64Array(side * side * 3);
  const canonical =
    exaggeration && exaggeration.scale !== 1
      ? new Float64Array(ecef.length)
      : undefined;
  const uvs = new Float32Array(side * side * 2);
  const capNorth = tile.y === 0;
  const capSouth = tile.y === worldRows - 1;
  let minimumHeight = Infinity;
  for (let j = 0; j < side; j += 1) {
    for (let i = 0; i < side; i += 1) {
      const ci = clampIndex(i, n);
      const cj = clampIndex(j, n);
      const ring = ci !== i || cj !== j;
      const longitude = longitudeAt(ci);
      let latitude = latitudes[cj - 1]!;
      const sample = heightIndex(i, j);
      const original = surfaceHeights[sample]!;
      const surfaceHeight =
        validHeights?.[sample] === 0
          ? 0
          : exaggerateHeight(original, exaggeration);
      let skirt = 0;
      let v = (cj - 1) / n;
      if (ring && j === 0 && capNorth) {
        latitude = Math.PI / 2;
        v = CAP_V;
      } else if (ring && j === side - 1 && capSouth) {
        latitude = -Math.PI / 2;
        v = 1 - CAP_V;
      } else if (ring) {
        skirt = skirtDepth;
      }
      const h = surfaceHeight - skirt;
      minimumHeight = Math.min(minimumHeight, h);
      const k = j * side + i;
      ecef.set(geodeticToEcef({ longitude, latitude, height: h }), k * 3);
      canonical?.set(
        ecefToScene(
          frame,
          geodeticToEcef({ longitude, latitude, height: original - skirt }),
        ),
        k * 3,
      );
      uvs[k * 2] = (ci - 1) / n;
      uvs[k * 2 + 1] = v;
    }
  }

  const scenePositions = new Float64Array(side * side * 3);
  for (let k = 0; k < side * side; k += 1) {
    scenePositions.set(
      ecefToScene(frame, [ecef[k * 3]!, ecef[k * 3 + 1]!, ecef[k * 3 + 2]!]),
      k * 3,
    );
  }
  const middle = (n / 2 + 1) * side + n / 2 + 1;
  const origin: Vec3 = [
    scenePositions[middle * 3]!,
    scenePositions[middle * 3 + 1]!,
    scenePositions[middle * 3 + 2]!,
  ];
  const offsets = new Float32Array(side * side * 4);
  let halfExtent = 0;
  for (let k = 0; k < side * side; k += 1) {
    const i = k % side;
    const j = (k - i) / side;
    const interior = i === clampIndex(i, n) && j === clampIndex(j, n);
    for (let c = 0; c < 3; c += 1) {
      const offset = scenePositions[k * 3 + c]! - origin[c]!;
      offsets[k * 4 + c] = offset;
      // Polar cap vertices sit hundreds of kilometers away at the pole, and
      // their rounding only moves the cap, so precision follows the surface.
      if (interior) halfExtent = Math.max(halfExtent, Math.abs(offset));
    }
  }

  const centerLongitude = (rect.west + rect.east) / 2;
  const centerLatitude = latitudes[n / 2]!;
  const up = ecefDirectionToScene(
    frame,
    geodeticNormal(centerLongitude, centerLatitude),
  );
  const east = ecefDirectionToScene(frame, [
    -Math.sin(centerLongitude),
    Math.cos(centerLongitude),
    0,
  ]);
  const north: Vec3 = [
    up[1] * east[2] - up[2] * east[1],
    up[2] * east[0] - up[0] * east[2],
    up[0] * east[1] - up[1] * east[0],
  ];
  const axes = [east, north, up] as const;
  const surfacePoints = new Float64Array((n + 1) * (n + 1) * 3);
  for (let j = 0; j <= n; j += 1) {
    for (let i = 0; i <= n; i += 1) {
      const k = (j + 1) * side + i + 1;
      surfacePoints.set(
        scenePositions.subarray(k * 3, k * 3 + 3),
        (j * (n + 1) + i) * 3,
      );
    }
  }

  const errors: PatchErrors = {
    data: dataError,
    chordSag: sag,
    precision: f32Step(halfExtent),
  };
  return {
    tile,
    segments: n,
    origin,
    offsets,
    uvs,
    scenePositions: canonical ?? scenePositions,
    renderedPositions: canonical ? scenePositions : undefined,
    validHeights,
    bounds: orientedBoxOfPoints(scenePositions, axes),
    surfaceBounds: orientedBoxOfPoints(surfacePoints, axes),
    occludee: occludeeFromPositions(
      ecef,
      geodeticToEcef({
        longitude: centerLongitude,
        latitude: centerLatitude,
        height: 0,
      }),
      Math.min(minimumHeight, options.horizonMinimumHeight ?? 0),
    ),
    errors,
    geometricError: Math.max(errors.data, errors.chordSag, errors.precision),
  };
};

/** Vertices per patch, ring included. */
export const patchVertexCount = (segments: number): number =>
  (segments + 3) ** 2;

/** Triangle-list vertices per patch when cells are expanded procedurally. */
export const patchDrawVertexCount = (segments: number): number =>
  (segments + 2) ** 2 * 6;

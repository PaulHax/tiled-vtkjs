import {
  enuBasis,
  geodeticNormal,
  geodeticToEcef,
  WGS84_A,
} from "../core/ellipsoid";
import type { Vec3 } from "../core/geometry";
import { occludeeFromPositions, type Occludee } from "../core/horizon";
import { orientedBoxOfPoints, type OrientedBox } from "../core/orientedBox";
import {
  ecefDirectionToScene,
  ecefToScene,
  type SceneFrame,
} from "../core/sceneFrame";
import {
  mercatorYToLatitude,
  tileRectangle,
  type TileId,
} from "../core/webMercator";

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
  /** Coarser elevation grid sampled by a temporarily subdivided patch. */
  readonly elevationAncestor?: TileId;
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
  /** Ellipsoidal heights of the interior grid before exaggeration. */
  readonly heights: Float64Array;
  readonly exaggeration?: HeightExaggeration;
  /** Present when the interior height grid contains gaps. */
  readonly validHeights?: Uint8Array;
  /** Bounds of everything drawn, skirts and caps included. */
  readonly bounds: OrientedBox;
  /** Bounds of the surface alone, used for distance. */
  readonly surfaceBounds: OrientedBox;
  readonly occludee: Occludee | undefined;
  /** Height used to shrink the horizon ellipsoid, even for whole-world patches. */
  readonly horizonMinimumHeight?: number;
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

const patchGrid = (tile: TileId, segments: number) => {
  if (!Number.isInteger(segments) || segments < 2 || segments % 2) {
    throw new RangeError("segments must be an even integer of at least 2");
  }
  const rect = tileRectangle(tile);
  const worldRows = 2 ** tile.z;
  const latitudes = Array.from({ length: segments + 1 }, (_, j) =>
    mercatorYToLatitude((tile.y + j / segments) / worldRows),
  );
  let maxRowAngle = 0;
  for (let j = 0; j < segments; j += 1) {
    maxRowAngle = Math.max(maxRowAngle, latitudes[j]! - latitudes[j + 1]!);
  }
  const width = rect.east - rect.west;
  return {
    latitudes,
    sag: chordSag(Math.max(width / segments, maxRowAngle)),
    longitudeAt: (i: number) => rect.west + (i / segments) * width,
    centerLongitude: (rect.west + rect.east) / 2,
    capNorth: tile.y === 0,
    capSouth: tile.y === worldRows - 1,
  };
};

// The skirt only has to hide gaps between neighbors whose errors differ, so
// it scales with this level's error, as in CesiumJS.
const patchSkirtDepth = (dataError: number, sag: number) =>
  Math.min(1000, 4 * Math.max(dataError, sag, 0.01));

const patchErrors = (data: number, sag: number, halfExtent: number) => {
  const precision = f32Step(halfExtent);
  return {
    errors: { data, chordSag: sag, precision },
    geometricError: Math.max(data, sag, precision),
  };
};

/** Snapshot application-owned height callbacks before preparing a mesh in a worker. */
export const samplePatchHeights = (
  tile: TileId,
  segments: number,
  height: HeightSampler,
) => {
  const { latitudes, longitudeAt } = patchGrid(tile, segments);
  const values = new Float64Array((segments + 1) ** 2);
  let index = 0;
  for (const latitude of latitudes)
    for (let i = 0; i <= segments; i += 1)
      values[index++] = height(longitudeAt(i), latitude) ?? NaN;
  return values;
};

export const tessellatePatch = (
  frame: SceneFrame,
  tile: TileId,
  options: PatchOptions = {},
): SurfacePatch => {
  const n = options.segments ?? DEFAULT_SEGMENTS;
  const { latitudes, sag, longitudeAt, centerLongitude, capNorth, capSouth } =
    patchGrid(tile, n);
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
  const side = n + 3;

  const surfaceHeights = new Float64Array((n + 1) * (n + 1));
  let validHeights: Uint8Array | undefined;
  for (let j = 0; j <= n; j += 1) {
    for (let i = 0; i <= n; i += 1) {
      const index = j * (n + 1) + i;
      const sample = height(longitudeAt(i), latitudes[j]!);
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

  const skirtDepth = patchSkirtDepth(dataError, sag);
  const ecef = new Float64Array(side * side * 3);
  const canonical =
    exaggeration && exaggeration.scale !== 1
      ? new Float64Array(ecef.length)
      : undefined;
  const uvs = new Float32Array(side * side * 2);
  let minimumHeight = Infinity;
  for (let j = 0; j < side; j += 1) {
    for (let i = 0; i < side; i += 1) {
      const ci = clampIndex(i, n);
      const cj = clampIndex(j, n);
      const ring = ci !== i || cj !== j;
      const longitude = longitudeAt(ci - 1);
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

  const horizonMinimumHeight = Math.min(
    minimumHeight,
    options.horizonMinimumHeight ?? 0,
  );
  return {
    tile,
    segments: n,
    origin,
    offsets,
    uvs,
    scenePositions: canonical ?? scenePositions,
    renderedPositions: canonical ? scenePositions : undefined,
    heights: surfaceHeights,
    exaggeration,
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
      horizonMinimumHeight,
    ),
    horizonMinimumHeight,
    ...patchErrors(dataError, sag, halfExtent),
  };
};

/** Interpolate elevation at normalized Web Mercator coordinates. */
export const patchSampleHeight = (
  patch: SurfacePatch,
  worldX: number,
  worldY: number,
): number | undefined => {
  const { tile, segments, heights, validHeights } = patch;
  const count = 2 ** tile.z;
  const x = (worldX * count - tile.x) * segments;
  const y = (worldY * count - tile.y) * segments;
  if (x < 0 || x > segments || y < 0 || y > segments) return undefined;
  const col = Math.min(Math.floor(x), segments - 1);
  const row = Math.min(Math.floor(y), segments - 1);
  const u = x - col;
  const v = y - row;
  const topLeft = row * (segments + 1) + col;
  const bottomRight = topLeft + segments + 2;
  const [middle, topWeight, middleWeight, bottomWeight] =
    u >= v
      ? [topLeft + 1, 1 - u, u - v, v]
      : [topLeft + segments + 1, 1 - v, v - u, u];
  if (
    validHeights &&
    ((topWeight > 0 && !validHeights[topLeft]) ||
      (middleWeight > 0 && !validHeights[middle]) ||
      (bottomWeight > 0 && !validHeights[bottomRight]))
  )
    return undefined;
  return (
    topWeight * heights[topLeft]! +
    middleWeight * heights[middle]! +
    bottomWeight * heights[bottomRight]!
  );
};

export const patchReferenceHeight = (
  patch: SurfacePatch,
  worldX: number,
  worldY: number,
): number | undefined => {
  const height = patchSampleHeight(patch, worldX, worldY);
  return height === undefined
    ? undefined
    : exaggerateHeight(height, patch.exaggeration);
};

type Range = { min: number; max: number };

const emptyRange = (): Range => ({ min: Infinity, max: -Infinity });

const include = (range: Range, min: number, max: number) => {
  range.min = Math.min(range.min, min);
  range.max = Math.max(range.max, max);
};

/** Describes the flat grid in time proportional to its rows and columns. */
export const describeFlatPatch = (
  frame: SceneFrame,
  tile: TileId,
  segments: number,
  dataError: number,
): Pick<
  SurfacePatch,
  "bounds" | "surfaceBounds" | "errors" | "geometricError"
> => {
  const { latitudes, sag, longitudeAt, centerLongitude, capNorth, capSouth } =
    patchGrid(tile, segments);
  const centerLatitude = latitudes[segments / 2]!;
  const originEcef = geodeticToEcef({
    longitude: longitudeAt(segments / 2),
    latitude: centerLatitude,
    height: 0,
  });
  const { east, north, up } = enuBasis(centerLongitude, centerLatitude);
  const axes = [
    ecefDirectionToScene(frame, east),
    ecefDirectionToScene(frame, north),
    ecefDirectionToScene(frame, up),
  ] as const;
  const skirtDepth = patchSkirtDepth(dataError, sag);
  const west = longitudeAt(0);
  const step = (longitudeAt(segments) - west) / segments;
  const fullTurn = 2 * Math.PI;
  const atLatitude = (latitude: number, height: number): Vec3 =>
    geodeticToEcef({ longitude: 0, latitude, height });
  const rows = latitudes.map((latitude) => atLatitude(latitude, 0));
  const skirts = latitudes.map((latitude) => atLatitude(latitude, -skirtDepth));

  const project = (axis: Vec3, ring: boolean) => {
    // Each row scales the longitude factors by its nonnegative radius from
    // the polar axis. The same two columns therefore bound every full row.
    const factor = (column: number) => {
      const longitude = longitudeAt(column);
      return axis[0] * Math.cos(longitude) + axis[1] * Math.sin(longitude);
    };
    const first = factor(0);
    const last = factor(segments);
    const edges = { min: Math.min(first, last), max: Math.max(first, last) };
    const longitude = { ...edges };
    // On each monotone arc the extreme sample is at an endpoint or the
    // column nearest a stationary angle of the projected longitude.
    const nearest = (angle: number) => {
      const delta = (((angle - west) % fullTurn) + fullTurn) % fullTurn;
      return Math.min(segments, Math.round(delta / step));
    };
    const maximum = Math.atan2(axis[1], axis[0]);
    const high = factor(nearest(maximum));
    const low = factor(nearest(maximum + Math.PI));
    include(longitude, low, high);
    const offset =
      originEcef[0] * axis[0] +
      originEcef[1] * axis[1] +
      originEcef[2] * axis[2];
    const addRow = (range: Range, [radius, , z]: Vec3, factors: Range) => {
      const vertical = z * axis[2] - offset;
      include(
        range,
        radius * factors.min + vertical,
        radius * factors.max + vertical,
      );
    };
    const surface = emptyRange();
    for (const row of rows) addRow(surface, row, longitude);
    const full = { ...surface };
    if (ring) {
      for (let j = 0; j <= segments; j += 1) {
        const horizontal =
          (j === 0 && !capNorth) || (j === segments && !capSouth);
        addRow(full, skirts[j]!, horizontal ? longitude : edges);
      }
      if (capNorth) addRow(full, atLatitude(Math.PI / 2, 0), longitude);
      if (capSouth) addRow(full, atLatitude(-Math.PI / 2, 0), longitude);
    }
    return { surface, full };
  };
  const e = project(east, true);
  const n = project(north, true);
  const u = project(up, true);
  const midpoint = ({ min, max }: Range) => (min + max) / 2;
  // Projection and frame conversion round differently from the drawn grid.
  const extent = ({ min, max }: Range) =>
    (max - min) / 2 + 16 * Number.EPSILON * WGS84_A;
  const box = (
    easting: Range,
    northing: Range,
    elevation: Range,
  ): OrientedBox => {
    const x = midpoint(easting);
    const y = midpoint(northing);
    const z = midpoint(elevation);
    return {
      axes,
      center: ecefToScene(frame, [
        originEcef[0] + east[0] * x + north[0] * y + up[0] * z,
        originEcef[1] + east[1] * x + north[1] * y + up[1] * z,
        originEcef[2] + east[2] * x + north[2] * y + up[2] * z,
      ]),
      halfExtents: [extent(easting), extent(northing), extent(elevation)],
    };
  };
  let halfExtent = 0;
  for (const axis of [frame.east, frame.north, frame.up]) {
    const { min, max } = project(axis, false).surface;
    halfExtent = Math.max(halfExtent, -min, max);
  }
  return {
    bounds: box(e.full, n.full, u.full),
    surfaceBounds: box(e.surface, n.surface, u.surface),
    ...patchErrors(dataError, sag, halfExtent),
  };
};

/** Vertices per patch, ring included. */
export const patchVertexCount = (segments: number): number =>
  (segments + 3) ** 2;

/** Triangle-list vertices per patch when cells are expanded procedurally. */
export const patchDrawVertexCount = (segments: number): number =>
  (segments + 2) ** 2 * 6;

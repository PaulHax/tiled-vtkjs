/**
 * LineBucket.addLine from src/data/bucket/line_bucket.ts with 32-bit
 * distances and no globe subdivision, offset vectors or gradients.
 * MapLibre GL JS 6.19.0, Copyright (c) 2023, MapLibre contributors.
 * Includes Mapbox GL JS v1.13, Copyright (c) 2020, Mapbox.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

import {
  clampInt16,
  growableBytes,
  growableUint32,
  type GrowableUint32,
} from "./growable";

export type LineJoin = "bevel" | "round" | "miter";
export type LineCap = "butt" | "round" | "square";

export const LINE_VERTEX_BYTES = 12;

/** Recover extrusion by multiplying snorm8 by 127/63. */
export const EXTRUDE_SCALE = 63;

/** Quantize length to half a tile unit. */
export const LINE_DISTANCE_SCALE = 2;

const TILE_EXTENT = 8192;
const SHARP_CORNER_COSINE = Math.cos((75 / 2) * (Math.PI / 180));
const CORNER_INSET = 15;
const DEGREES_PER_STEP = 20;

type Coordinate = { readonly x: number; readonly y: number };

const position = (x: number, y: number): Coordinate => ({ x, y });
const add = (a: Coordinate, b: Coordinate) => position(a.x + b.x, a.y + b.y);
const subtract = (a: Coordinate, b: Coordinate) =>
  position(a.x - b.x, a.y - b.y);
const scale = (a: Coordinate, k: number) => position(a.x * k, a.y * k);
const magnitude = (a: Coordinate) => Math.sqrt(a.x * a.x + a.y * a.y);
const unit = (a: Coordinate) => scale(a, 1 / magnitude(a));
const perpendicular = (a: Coordinate) => position(-a.y, a.x);
const round = (a: Coordinate) => position(Math.round(a.x), Math.round(a.y));
const distanceBetween = (a: Coordinate, b: Coordinate) =>
  magnitude(subtract(a, b));
const equals = (a: Coordinate, b: Coordinate) => a.x === b.x && a.y === b.y;

export type LineBuilder = Readonly<{
  vertices: ReturnType<typeof growableBytes>;
  indices: GrowableUint32;
  vertexCount: number;
}>;

export const createLineBuilder = (): LineBuilder => {
  const vertexData = growableBytes(LINE_VERTEX_BYTES * 1024);
  return {
    vertices: vertexData,
    indices: growableUint32(4096),
    get vertexCount() {
      return vertexData.byteLength / LINE_VERTEX_BYTES;
    },
  };
};

const clampSnorm8 = (item: number) => Math.max(-127, Math.min(127, item));

type StrokeState = {
  readonly builder: LineBuilder;
  distance: number;
  leftIndex: number;
  rightIndex: number;
};

const emitSideVertex = (
  state: StrokeState,
  { x, y }: Coordinate,
  extrudeX: number,
  extrudeY: number,
  roundFlag: boolean,
  up: boolean,
): void => {
  const { builder } = state;
  const vertexIndex = builder.vertexCount;
  const currentView = builder.vertices.reserve(LINE_VERTEX_BYTES);
  const at = currentView.offset;
  currentView.data.setInt16(at, clampInt16(x), true);
  currentView.data.setInt16(at + 2, clampInt16(y), true);
  currentView.data.setInt8(
    at + 4,
    clampSnorm8(Math.round(EXTRUDE_SCALE * extrudeX)),
  );
  currentView.data.setInt8(
    at + 5,
    clampSnorm8(Math.round(EXTRUDE_SCALE * extrudeY)),
  );
  currentView.data.setUint8(at + 6, (roundFlag ? 1 : 0) | (up ? 2 : 0));
  currentView.data.setUint8(at + 7, 0);
  currentView.data.setUint32(
    at + 8,
    Math.round(state.distance * LINE_DISTANCE_SCALE),
    true,
  );
  if (state.leftIndex >= 0 && state.rightIndex >= 0)
    builder.indices.push3(state.leftIndex, vertexIndex, state.rightIndex);
  if (up) state.rightIndex = vertexIndex;
  else state.leftIndex = vertexIndex;
};

const emitVertex = (
  state: StrokeState,
  p: Coordinate,
  normal: Coordinate,
  endLeft: number,
  endRight: number,
  roundFlag = false,
): void => {
  const leftExtrudeX = normal.x + normal.y * endLeft;
  const leftExtrudeY = normal.y - normal.x * endLeft;
  const rightExtrudeX = -normal.x + normal.y * endRight;
  const rightExtrudeY = -normal.y - normal.x * endRight;
  emitSideVertex(state, p, leftExtrudeX, leftExtrudeY, roundFlag, false);
  emitSideVertex(state, p, rightExtrudeX, rightExtrudeY, roundFlag, true);
};

/** Triangulate points in [first, end). Polygon seams need joins instead of caps. */
export const addLine = (
  builder: LineBuilder,
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  polygonal: boolean,
  join: LineJoin,
  cap: LineCap,
  miterLimit: number,
  roundLimit: number,
): void => {
  const vertexData: Coordinate[] = [];
  for (let itemIndex = firstItem; itemIndex < stop; itemIndex++)
    vertexData.push(
      position(coords[2 * itemIndex]!, coords[2 * itemIndex + 1]!),
    );
  const state: StrokeState = {
    builder,
    distance: 0,
    leftIndex: -1,
    rightIndex: -1,
  };

  let vertexCount = vertexData.length;
  while (
    vertexCount >= 2 &&
    equals(vertexData[vertexCount - 1]!, vertexData[vertexCount - 2]!)
  )
    vertexCount--;
  let begin = 0;
  while (
    begin < vertexCount - 1 &&
    equals(vertexData[begin]!, vertexData[begin + 1]!)
  )
    begin++;
  if (vertexCount - begin < (polygonal ? 3 : 2)) return;

  if (join === "bevel") miterLimit = 1.05;

  const cornerInset = (CORNER_INSET * TILE_EXTENT) / 512;

  let currentVertex: Coordinate | undefined;
  let previousVertex: Coordinate | undefined;
  let nextVertex: Coordinate | undefined;
  let previousNormal: Coordinate | undefined;
  let nextNormal: Coordinate | undefined;

  if (polygonal) {
    currentVertex = vertexData[vertexCount - 2]!;
    nextNormal = perpendicular(
      unit(subtract(vertexData[begin]!, currentVertex)),
    );
  }

  for (let i = begin; i < vertexCount; i++) {
    nextVertex =
      i === vertexCount - 1
        ? polygonal
          ? vertexData[begin + 1]
          : undefined
        : vertexData[i + 1];

    if (nextVertex && equals(vertexData[i]!, nextVertex)) continue;

    if (nextNormal) previousNormal = nextNormal;
    if (currentVertex) previousVertex = currentVertex;

    currentVertex = vertexData[i]!;

    nextNormal = nextVertex
      ? perpendicular(unit(subtract(nextVertex, currentVertex)))
      : previousNormal;
    previousNormal ??= nextNormal;
    const previous = previousNormal!;
    const nextValue = nextNormal!;

    // An exact reversal has no finite miter.
    let joinNormal = add(previous, nextValue);
    if (joinNormal.x !== 0 || joinNormal.y !== 0) joinNormal = unit(joinNormal);

    const cosAngle = previous.x * nextValue.x + previous.y * nextValue.y;
    const cosHalfAngle =
      joinNormal.x * nextValue.x + joinNormal.y * nextValue.y;
    const miterDistance = cosHalfAngle !== 0 ? 1 / cosHalfAngle : Infinity;
    const turnAngle = 2 * Math.sqrt(2 - 2 * cosHalfAngle);
    const sharpTurn =
      cosHalfAngle < SHARP_CORNER_COSINE &&
      previousVertex !== undefined &&
      nextVertex !== undefined;
    const lineTurnsLeft =
      previous.x * nextValue.y - previous.y * nextValue.x > 0;

    if (sharpTurn && i > begin) {
      const previousLength = distanceBetween(currentVertex, previousVertex!);
      if (previousLength > 2 * cornerInset) {
        const newPrevVertex = subtract(
          currentVertex,
          round(
            scale(
              subtract(currentVertex, previousVertex!),
              cornerInset / previousLength,
            ),
          ),
        );
        state.distance += distanceBetween(previousVertex!, newPrevVertex);
        emitVertex(state, newPrevVertex, previous, 0, 0);
        previousVertex = newPrevVertex;
      }
    }

    const isJoin = previousVertex !== undefined && nextVertex !== undefined;
    let currentJoin: LineJoin | LineCap | "fakeround" | "flipbevel" = isJoin
      ? join
      : polygonal
        ? "butt"
        : cap;

    if (isJoin && currentJoin === "round") {
      if (miterDistance < roundLimit) currentJoin = "miter";
      else if (miterDistance <= 2) currentJoin = "fakeround";
    }

    if (currentJoin === "miter" && miterDistance > miterLimit)
      currentJoin = "bevel";

    if (currentJoin === "bevel") {
      if (miterDistance > 2) currentJoin = "flipbevel";
      if (miterDistance < miterLimit) currentJoin = "miter";
    }

    if (previousVertex)
      state.distance += distanceBetween(previousVertex, currentVertex);

    if (currentJoin === "miter") {
      emitVertex(state, currentVertex, scale(joinNormal, miterDistance), 0, 0);
    } else if (currentJoin === "flipbevel") {
      if (miterDistance > 100) {
        joinNormal = scale(nextValue, -1);
      } else {
        const bevelDistance =
          (miterDistance * magnitude(add(previous, nextValue))) /
          magnitude(subtract(previous, nextValue));
        joinNormal = scale(
          perpendicular(joinNormal),
          bevelDistance * (lineTurnsLeft ? -1 : 1),
        );
      }
      emitVertex(state, currentVertex, joinNormal, 0, 0);
      emitVertex(state, currentVertex, scale(joinNormal, -1), 0, 0);
    } else if (currentJoin === "bevel" || currentJoin === "fakeround") {
      const cursor = -Math.sqrt(miterDistance * miterDistance - 1);
      const offsetA = lineTurnsLeft ? cursor : 0;
      const offsetB = lineTurnsLeft ? 0 : cursor;

      if (previousVertex)
        emitVertex(state, currentVertex, previous, offsetA, offsetB);

      if (currentJoin === "fakeround") {
        const steps = Math.round(
          (turnAngle * 180) / Math.PI / DEGREES_PER_STEP,
        );
        for (let m = 1; m < steps; m++) {
          let t = m / steps;
          if (t !== 0.5) {
            // Interpolate approximately along the arc of the normals.
            const t2 = t - 0.5;
            const A =
              1.0904 +
              cosAngle * (-3.2452 + cosAngle * (3.55645 - cosAngle * 1.43519));
            const B = 0.848013 + cosAngle * (-1.06021 + cosAngle * 0.215638);
            t = t + t * t2 * (t - 1) * (A * t2 * t2 + B);
          }
          const extrude = scale(
            unit(add(scale(subtract(nextValue, previous), t), previous)),
            lineTurnsLeft ? -1 : 1,
          );
          emitSideVertex(
            state,
            currentVertex,
            extrude.x,
            extrude.y,
            false,
            lineTurnsLeft,
          );
        }
      }

      if (nextVertex)
        emitVertex(state, currentVertex, nextValue, -offsetA, -offsetB);
    } else if (currentJoin === "butt") {
      emitVertex(state, currentVertex, joinNormal, 0, 0);
    } else if (currentJoin === "square") {
      const offset = previousVertex ? 1 : -1;
      emitVertex(state, currentVertex, joinNormal, offset, offset);
    } else if (currentJoin === "round") {
      if (previousVertex) {
        emitVertex(state, currentVertex, previous, 0, 0);
        emitVertex(state, currentVertex, previous, 1, 1, true);
      }
      if (nextVertex) {
        emitVertex(state, currentVertex, nextValue, -1, -1, true);
        emitVertex(state, currentVertex, nextValue, 0, 0);
      }
    }

    if (sharpTurn && i < vertexCount - 1) {
      const nextSegmentLength = distanceBetween(currentVertex, nextVertex!);
      if (nextSegmentLength > 2 * cornerInset) {
        const emitCurrentVertex = add(
          currentVertex,
          round(
            scale(
              subtract(nextVertex!, currentVertex),
              cornerInset / nextSegmentLength,
            ),
          ),
        );
        state.distance += distanceBetween(currentVertex, emitCurrentVertex);
        emitVertex(state, emitCurrentVertex, nextValue, 0, 0);
        currentVertex = emitCurrentVertex;
      }
    }
  }
};

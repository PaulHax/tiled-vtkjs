import { describe, expect, it } from "vitest";
import {
  EXTRUDE_SCALE,
  LINE_DISTANCE_SCALE,
  LINE_VERTEX_BYTES,
  addLine,
  createLineBuilder,
  type LineCap,
  type LineJoin,
} from "./lineBucket";

type MeshVertex = {
  x: number;
  y: number;
  extrudeX: number;
  extrudeY: number;
  round: boolean;
  up: boolean;
  distance: number;
};

const buildGeometry = (
  points: readonly (readonly [number, number])[],
  join: LineJoin,
  cap: LineCap,
  { polygon: shape = false, miterLimit = 2, roundLimit = 1.05 } = {},
) => {
  const builder = createLineBuilder();
  addLine(
    builder,
    points.flat(),
    0,
    points.length,
    shape,
    join,
    cap,
    miterLimit,
    roundLimit,
  );
  const byteView = new DataView(builder.vertices.finish());
  const vertexData: MeshVertex[] = [];
  for (let at = 0; at < byteView.byteLength; at += LINE_VERTEX_BYTES)
    vertexData.push({
      x: byteView.getInt16(at, true),
      y: byteView.getInt16(at + 2, true),
      extrudeX: byteView.getInt8(at + 4),
      extrudeY: byteView.getInt8(at + 5),
      round: (byteView.getUint8(at + 6) & 1) === 1,
      up: (byteView.getUint8(at + 6) & 2) === 2,
      distance: byteView.getUint32(at + 8, true),
    });
  const indexData = Array.from(builder.indices.finish());
  return {
    vertices: vertexData,
    indices: indexData,
    vertexCount: builder.vertexCount,
  };
};

const areaOfTriangle = (
  vertexData: readonly MeshVertex[],
  [first, second, third]: readonly number[],
  halfStroke: number,
) => {
  const lookup = (itemIndex: number) => {
    const currentVertex = vertexData[itemIndex]!;
    return [
      currentVertex.x + (currentVertex.extrudeX / EXTRUDE_SCALE) * halfStroke,
      currentVertex.y + (currentVertex.extrudeY / EXTRUDE_SCALE) * halfStroke,
    ];
  };
  const [ax, ay] = lookup(first!);
  const [bx, by] = lookup(second!);
  const [cx, cy] = lookup(third!);
  return ((bx! - ax!) * (cy! - ay!) - (cx! - ax!) * (by! - ay!)) / 2;
};

const triangles = (indexData: readonly number[]) =>
  Array.from({ length: indexData.length / 3 }, (_, itemIndex) =>
    indexData.slice(3 * itemIndex, 3 * itemIndex + 3),
  );

describe("addLine", () => {
  it("extrudes along both normal directions", () => {
    const { vertices: vertexData, indices: indexData } = buildGeometry(
      [
        [0, 0],
        [100, 0],
      ],
      "miter",
      "butt",
    );
    expect(
      vertexData.map(({ x, y, extrudeX, extrudeY, up }) => [
        x,
        y,
        extrudeX,
        extrudeY,
        up,
      ]),
    ).toEqual([
      [0, 0, 0, 63, false],
      [0, 0, 0, -63, true],
      [100, 0, 0, 63, false],
      [100, 0, 0, -63, true],
    ]);
    expect(indexData).toEqual([0, 2, 1, 2, 3, 1]);
    expect(vertexData.map(({ distance: separation }) => separation)).toEqual([
      0,
      0,
      100 * LINE_DISTANCE_SCALE,
      100 * LINE_DISTANCE_SCALE,
    ]);
    const area = triangles(indexData).reduce(
      (total, triangle) =>
        total + Math.abs(areaOfTriangle(vertexData, triangle, 10)),
      0,
    );
    expect(area).toBeCloseTo(100 * 20, 6);
  });

  it("counts vertices for each cap", () => {
    const pathLine: [number, number][] = [
      [0, 0],
      [200, 0],
    ];
    const totals = (cap: LineCap) => {
      const {
        vertexCount: numVertices,
        indices: indexData,
        vertices: vertexData,
      } = buildGeometry(pathLine, "miter", cap);
      return [
        numVertices,
        indexData.length / 3,
        vertexData.filter(({ round }) => round).length,
      ];
    };
    expect(totals("butt")).toEqual([4, 2, 0]);
    expect(totals("square")).toEqual([4, 2, 0]);
    expect(totals("round")).toEqual([8, 6, 4]);
    // Each square end adds half the line width.
    const square = buildGeometry(pathLine, "miter", "square").vertices;
    expect(square[0]).toMatchObject({ extrudeX: -63, extrudeY: 63 });
    expect(square[3]).toMatchObject({ extrudeX: 63, extrudeY: -63 });
  });

  it("constructs each join at 90 degrees", () => {
    const corner: [number, number][] = [
      [0, 0],
      [200, 0],
      [200, 200],
    ];
    const count = (join: LineJoin) =>
      buildGeometry(corner, join, "butt").vertexCount;
    expect(count("miter")).toBe(2 + 2 + 2);
    expect(count("bevel")).toBe(2 + 4 + 2);
    expect(count("round")).toBe(2 + 7 + 2);
    const miter = buildGeometry(corner, "miter", "butt").vertices[2]!;
    expect([miter.extrudeX, miter.extrudeY]).toEqual([-63, 63]);
  });

  it("bevels long miters and flips past two widths", () => {
    const sharp: [number, number][] = [
      [0, 0],
      [200, 0],
      [0, 40],
    ];
    expect(buildGeometry(sharp, "miter", "butt").vertexCount).toBe(2 + 4 + 2);
    expect(
      buildGeometry(sharp, "miter", "butt", { miterLimit: 20 }).vertexCount,
    ).toBe(2 + 2 + 2);
    expect(buildGeometry(sharp, "round", "butt").vertexCount).toBe(2 + 8 + 2);
  });

  it("closes rings with a join", () => {
    const contour: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
      [0, 0],
    ];
    const { vertices: vertexData, vertexCount: numVertices } = buildGeometry(
      contour,
      "miter",
      "round",
      {
        polygon: true,
      },
    );
    expect(numVertices).toBe(10);
    expect(vertexData.some(({ round }) => round)).toBe(false);
    expect([vertexData[0]!.extrudeX, vertexData[0]!.extrudeY]).toEqual([
      63, 63,
    ]);
    expect(vertexData.at(-1)!.distance).toBe(500 * LINE_DISTANCE_SCALE);
  });

  it("skips coincident points and collapsed lines", () => {
    expect(
      buildGeometry(
        [
          [0, 0],
          [0, 0],
          [100, 0],
          [100, 0],
        ],
        "miter",
        "butt",
      ).vertexCount,
    ).toBe(4);
    expect(buildGeometry([[5, 5]], "miter", "butt").vertexCount).toBe(0);
    expect(
      buildGeometry(
        [
          [5, 5],
          [5, 5],
        ],
        "miter",
        "butt",
      ).vertexCount,
    ).toBe(0);
  });

  it("maintains winding and index bounds on straight sections", () => {
    const {
      vertices: vertexData,
      indices: indexData,
      vertexCount: numVertices,
    } = buildGeometry(
      [
        [0, 0],
        [300, 10],
        [600, 0],
        [900, 30],
      ],
      "round",
      "round",
    );
    expect(
      indexData.every(
        (vertexIndex) => vertexIndex >= 0 && vertexIndex < numVertices,
      ),
    ).toBe(true);
    const windingSigns = new Set(
      triangles(indexData)
        .map((triangle) => Math.sign(areaOfTriangle(vertexData, triangle, 8)))
        .filter((sign) => sign !== 0),
    );
    expect(windingSigns.size).toBe(1);
  });
});

const MAPLIBRE_ROOT = "../../../node_modules/maplibre-gl/src/";
const [{ LineBucket }, components, { SegmentVector }, { default: Point }] =
  await Promise.all([
    import(/* @vite-ignore */ MAPLIBRE_ROOT + "data/bucket/line_bucket.ts"),
    import(/* @vite-ignore */ MAPLIBRE_ROOT + "data/array_types.g.ts"),
    import(/* @vite-ignore */ MAPLIBRE_ROOT + "data/segment.ts"),
    import(/* @vite-ignore */ "@mapbox/point-geometry"),
  ]);

const referenceLine = (
  points: readonly (readonly [number, number])[],
  join: LineJoin,
  cap: LineCap,
  shape: boolean,
) => {
  const layoutSpec = new components.LineLayoutArray();
  const extra = new components.LineExtLayoutArray();
  const indexData = new components.TriangleIndexArray();
  // Expose MapLibre's prototype views and stride before growing the buffer.
  for (const items of [layoutSpec, extra, indexData]) {
    for (const keyName of Object.keys(items))
      if (items[keyName] === undefined) delete items[keyName];
    items.capacity = -1;
    items.resize(0);
  }
  const meshBucket = Object.assign(Object.create(LineBucket.prototype), {
    layoutVertexArray: layoutSpec,
    layoutVertexArray2: extra,
    indexArray: indexData,
    segments: new SegmentVector(),
    overscaling: 1,
    lineClipsArray: [],
  });
  meshBucket.addLine(
    points.map(([localX, localY]) => new Point(localX, localY)),
    { type: shape ? 3 : 2 },
    join,
    cap,
    2,
    1.05,
    undefined,
    undefined,
  );
  const vertexData = Array.from(
    { length: layoutSpec.length as number },
    (_, itemIndex) => {
      const x = layoutSpec.int16[5 * itemIndex] as number;
      const y = layoutSpec.int16[5 * itemIndex + 1] as number;
      return {
        x: x >> 1,
        y: y >> 1,
        extrudeX: (layoutSpec.uint8[10 * itemIndex + 4] as number) - 128,
        extrudeY: (layoutSpec.uint8[10 * itemIndex + 5] as number) - 128,
        round: (x & 1) === 1,
        up: (y & 1) === 1,
        halfDistance:
          ((layoutSpec.uint8[10 * itemIndex + 6] as number) >> 2) +
          ((layoutSpec.uint8[10 * itemIndex + 7] as number) << 6),
      };
    },
  );
  const triangleIds = Array.from(
    { length: 3 * (indexData.length as number) },
    (_, itemIndex) => indexData.uint16[itemIndex] as number,
  );
  return { vertices: vertexData, indices: triangleIds };
};

describe("MapLibre line geometry", () => {
  const geometries: [string, [number, number][], boolean][] = [
    [
      "straight",
      [
        [0, 0],
        [400, 0],
      ],
      false,
    ],
    [
      "zigzag",
      [
        [0, 0],
        [300, 50],
        [50, 100],
        [50, 100],
        [350, 150],
      ],
      false,
    ],
    [
      "hairpin",
      [
        [0, 0],
        [300, 0],
        [0, 6],
      ],
      false,
    ],
    [
      "gentle",
      [
        [0, 0],
        [300, 20],
        [600, 30],
        [900, 20],
      ],
      false,
    ],
    // Long segments need intermediate vertices for even dashes.
    [
      "sharp corner",
      [
        [0, 0],
        [2000, 0],
        [400, 900],
      ],
      false,
    ],
    [
      "ring",
      [
        [0, 0],
        [500, 0],
        [500, 300],
        [250, 450],
        [0, 300],
        [0, 0],
      ],
      true,
    ],
  ];
  const joinStyles: LineJoin[] = ["miter", "bevel", "round"];
  const capStyles: LineCap[] = ["butt", "round", "square"];
  for (const [fieldName, points, shape] of geometries)
    for (const join of joinStyles)
      for (const cap of capStyles)
        it(fieldName + " with " + join + " joins and " + cap + " caps", () => {
          const actual = buildGeometry(points, join, cap, { polygon: shape });
          const reference = referenceLine(points, join, cap, shape);
          expect(actual.indices).toEqual(reference.indices);
          expect(
            actual.vertices.map(({ x, y, extrudeX, extrudeY, round, up }) => ({
              x,
              y,
              extrudeX,
              extrudeY,
              round,
              up,
            })),
          ).toEqual(
            reference.vertices.map(
              ({ x, y, extrudeX, extrudeY, round, up }) => ({
                x,
                y,
                extrudeX,
                extrudeY,
                round,
                up,
              }),
            ),
          );
          // Compare the reference's half-unit truncation with quarter-scaled rounded distances.
          actual.vertices.forEach(({ distance }, index) =>
            expect(
              Math.abs(distance / 4 - reference.vertices[index]!.halfDistance),
            ).toBeLessThanOrEqual(1.125),
          );
        });
});

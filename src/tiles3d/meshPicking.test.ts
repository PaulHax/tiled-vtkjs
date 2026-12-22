import { describe, expect, it } from "vitest";

import { lookAt } from "../core/sceneCamera";
import { packMeshPages } from "./meshPageData";
import { pickSubmittedTriangles, type SubmittedMeshTile } from "./meshPicking";

const view = lookAt([0, 0, -5], [0, 0, 0], [0, 1, 0], {
  viewportCssPx: [100, 100],
  orthographic: { parallelScale: 1, far: 15 },
});

const tile = (id: string, z: number): SubmittedMeshTile => ({
  id,
  origin: [0, 0, z],
  primitives: [
    {
      doubleSided: true,
      positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]),
      indices: new Uint16Array([0, 1, 2]),
    },
  ],
});

describe("submitted mesh picking", () => {
  it("picks through a culled back face but keeps it for two-sided terrain coverage", () => {
    const packed = (doubleSided: boolean, indices: number[]) =>
      packMeshPages(
        [
          {
            kind: "mesh",
            positions: tile("near", 0).primitives[0]!.positions,
            indices: new Uint16Array(indices),
            material: {
              baseColorFactor: [1, 1, 1, 1],
              raw: {
                version: 1,
                kind: "gltf-material",
                alphaMode: "OPAQUE",
                alphaCutoff: 0.5,
                doubleSided,
                unlit: true,
                metallicFactor: 0,
                roughnessFactor: 1,
                emissiveFactor: [0, 0, 0],
              },
            },
          },
        ],
        [0, 0, 0],
        { id: "near", depth: 0 },
      ).pick;
    const back = packed(false, [0, 1, 2]);
    const behind = tile("behind", 1);
    const pick = (near: SubmittedMeshTile) =>
      pickSubmittedTriangles(view, 50, 50, [near, behind]);
    expect(pick(back)).toMatchObject({ scenePoint: [0, 0, 1] });
    expect(pick(packed(false, [0, 2, 1]))).toMatchObject({
      scenePoint: [0, 0, 0],
    });
    expect(pick(packed(true, [0, 1, 2]))).toMatchObject({
      scenePoint: [0, 0, 0],
    });
    expect(
      pickSubmittedTriangles(view, 50, 50, [back], null, "both"),
    ).toMatchObject({ scenePoint: [0, 0, 0] });
  });

  it("returns the frontmost submitted triangle and common positive ray depth", () => {
    const result = pickSubmittedTriangles(view, 50, 50, [
      tile("far", 3),
      tile("near", 0),
    ]);
    expect(result).toEqual({
      status: "hit",
      rayDepth: 5,
      scenePoint: [0, 0, 0],
      distancePx: 0,
    });
  });

  it("rejects MASK holes and treats nearer compressed alpha as unavailable", () => {
    const masked: SubmittedMeshTile = {
      ...tile("masked", 0),
      primitives: [
        {
          ...tile("masked", 0).primitives[0]!,
          uvs: new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]),
          alphaMask: {
            kind: "known",
            factorAlpha: 1,
            cutoff: 0.5,
            texture: {
              width: 1,
              height: 1,
              alpha: new Uint8Array([0]),
              sampler: {
                magFilter: 9729,
                minFilter: 9729,
                wrapS: 33071,
                wrapT: 33071,
              },
            },
          },
        },
      ],
    };
    expect(pickSubmittedTriangles(view, 50, 50, [masked])).toEqual({
      status: "miss",
    });

    const unknown: SubmittedMeshTile = {
      ...tile("unknown", 0),
      primitives: [
        {
          ...tile("unknown", 0).primitives[0]!,
          alphaMask: { kind: "unknown", factorAlpha: 1, cutoff: 0.5 },
        },
      ],
    };
    expect(
      pickSubmittedTriangles(view, 50, 50, [tile("behind", 1), unknown]),
    ).toBeUndefined();
  });

  it.each([
    { cutoff: 0.5005, status: "hit" },
    { cutoff: 0.5015, status: "miss" },
  ])(
    "quantizes vertex alpha before barycentric interpolation at cutoff $cutoff",
    ({ cutoff, status }) => {
      const masked: SubmittedMeshTile = {
        ...tile("quantized", 0),
        primitives: [
          {
            ...tile("quantized", 0).primitives[0]!,
            alphaMask: {
              kind: "known",
              factorAlpha: 1,
              cutoff,
              vertexColors: new Float32Array([
                1, 1, 1, 0.4999, 1, 1, 1, 0.5001, 1, 1, 1, 0.5001,
              ]),
            },
          },
        ],
      };
      expect(pickSubmittedTriangles(view, 50, 50, [masked])).toMatchObject({
        status,
      });
    },
  );

  it("uses indexed and unindexed triangles and applies the live anchor matrix", () => {
    const translated: SubmittedMeshTile = {
      ...tile("translated", 0),
      primitives: [
        {
          doubleSided: true,
          positions: new Float32Array([
            -1.5, -0.5, 0, -0.5, -0.5, 0, -1, 0.5, 0,
          ]),
        },
      ],
    };
    const anchor = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1] as const;
    const result = pickSubmittedTriangles(view, 50, 50, [translated], {
      drawn: Array.from(anchor) as never,
      scene: Array.from(anchor) as never,
    });
    expect(result?.status).toBe("hit");
  });

  it("finds the hit where it is drawn but reports it where it is stored", () => {
    // Terrain drawn at 3x vertical exaggeration. The cursor lands on the
    // exaggerated surface, where the ray lands. The control point stores
    // the real elevation before applying the display scale.
    const heightScale = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1];
    const composed = pickSubmittedTriangles(view, 50, 50, [tile("source", 1)], {
      drawn: heightScale,
      scene: null,
    });
    const baked = pickSubmittedTriangles(view, 50, 50, [tile("baked", 3)]);

    // Same pixel, same depth through the drawn scene as geometry truly at z=3.
    expect(composed).toMatchObject({ status: "hit", rayDepth: 8 });
    expect(baked).toMatchObject({
      status: "hit",
      rayDepth: 8,
      scenePoint: [0, 0, 3],
    });
    // ...but the source geometry really sits at z=1, and that is what is reported.
    expect(
      (composed as unknown as { scenePoint: number[] }).scenePoint[2],
    ).toBeCloseTo(1);
  });

  it.each([true, false])(
    "keeps boundary hits in a partial mesh block (indexed: %s)",
    (indexed) => {
      const positions = new Float32Array(129 * 9);
      for (let i = 0; i < 129; i++) {
        const x = i === (indexed ? 0 : 128) ? 3 : 20;
        positions.set([x, 0, 0, x + 1, 0, 0, x, 1, 0], i * 9);
      }
      const primitive = {
        doubleSided: false,
        positions,
        indices: indexed
          ? Uint16Array.from({ length: 129 * 3 }, (_, i) => (i + 3) % (129 * 3))
          : undefined,
      };
      const mesh: SubmittedMeshTile = {
        id: "survey",
        origin: [-3, 0, 2],
        primitives: [primitive],
      };
      const pick = (t: SubmittedMeshTile) =>
        pickSubmittedTriangles(view, 50, 50, [t], null, "both");
      expect(pick(mesh)).toMatchObject({ scenePoint: [0, 0, 2] });
      expect(pick({ ...mesh, origin: [0, 0, 2] })).toEqual({ status: "miss" });
      expect(pick({ ...mesh, origin: [-3, 0, -1] })).toMatchObject({
        scenePoint: [0, 0, -1],
      });
    },
  );

  it("keeps a ray on a translated edge at large scene coordinates", () => {
    const x = 1e9 + 0.1;
    const camera = lookAt([x, 0, -5], [x, 0, 0], [0, 1, 0], {
      viewportCssPx: [100, 100],
      orthographic: { parallelScale: 1, far: 15 },
    });
    const mesh: SubmittedMeshTile = {
      id: "translated",
      origin: [0, 0, 0],
      primitives: [
        {
          origin: [1e9, 0, 0],
          positions: new Float32Array([-1, 0, 0, 0.1, -1, 0, 0.1, 1, 0]),
          indices: Uint32Array.from({ length: 65 * 3 }, (_, i) => i % 3),
          doubleSided: true,
        },
      ],
    };
    expect(pickSubmittedTriangles(camera, 50, 50, [mesh])).toMatchObject({
      status: "hit",
      rayDepth: 5,
    });
  });

  it("matches separate triangles for oblique rays through overlapping masked surfaces", () => {
    const camera = lookAt([2, 1, -5], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: [100, 100],
    });
    const positions = new Float32Array(131 * 9);
    const colors = new Float32Array(131 * 12).fill(1);
    const separate: SubmittedMeshTile["primitives"][number][] = [];
    for (let i = 0; i < 131; i++) {
      const x = ((i * 7) % 11) - 5,
        y = ((i * 5) % 9) - 4,
        z = i % 4;
      positions.set([x - 1, y - 1, z, x + 1, y - 1, z, x, y + 1, z], i * 9);
      if (i % 3 === 0) colors.fill(0, i * 12, i * 12 + 12);
      separate.push({
        doubleSided: true,
        positions: positions.subarray(i * 9, i * 9 + 9),
        alphaMask: {
          kind: "known",
          factorAlpha: 1,
          cutoff: 0.5,
          vertexColors: colors.subarray(i * 12, i * 12 + 12),
        },
      });
    }
    const mesh: SubmittedMeshTile = {
      id: "mesh",
      origin: [0, 0, 0],
      primitives: [
        {
          doubleSided: true,
          positions,
          alphaMask: {
            kind: "known",
            factorAlpha: 1,
            cutoff: 0.5,
            vertexColors: colors,
          },
        },
      ],
    };
    const reference = { ...mesh, primitives: separate };
    for (let x = 5; x < 100; x += 10)
      for (let y = 5; y < 100; y += 10) {
        expect(pickSubmittedTriangles(camera, x, y, [mesh])).toEqual(
          pickSubmittedTriangles(camera, x, y, [reference]),
        );
      }
  });

  it("uses a conservative projected tile-bounds prefilter", () => {
    const outside: SubmittedMeshTile = {
      ...tile("outside", 0),
      bounds: { min: [0.5, 0.5, 0], max: [0.9, 0.9, 0] },
    };
    expect(pickSubmittedTriangles(view, 10, 90, [outside])).toEqual({
      status: "miss",
    });
  });
});

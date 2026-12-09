import sharp from "sharp";

import type { JsonFixture } from "./tilesetJson";

type Color = readonly [number, number, number, number];
type Primitive = {
  readonly z: number;
  readonly color: Color;
  readonly alphaMode: "OPAQUE" | "MASK" | "BLEND";
  readonly unlit?: boolean;
  readonly texture?: "alpha" | "opaque";
  readonly xRange?: readonly [number, number];
  readonly normalZ?: number;
  readonly halfHeight?: number;
  readonly vertexAlpha?: number;
  readonly cutoff?: number;
};

const blue: Color = [0, 0, 1, 1];
const red: Color = [1, 0, 0, 1];
const white: Color = [1, 1, 1, 1];
const imagePng = (alpha: number) =>
  sharp(Buffer.from([255, 0, 0, alpha, 255, 0, 0, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();

const encode = (
  primitives: readonly Primitive[],
  footprintScale: number,
  png: Readonly<Record<"alpha" | "opaque", Buffer>>,
) => {
  const parts: Buffer[] = [];
  const views: { buffer: 0; byteOffset: number; byteLength: number }[] = [];
  const accessors: object[] = [];
  const materials: object[] = [];
  const images: object[] = [];
  const textures: { source: number; sampler: 0 }[] = [];
  const textureIds = new Map<"alpha" | "opaque", number>();
  let offset = 0;
  const view = (bytes: Buffer) => {
    const index = views.length;
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    parts.push(bytes);
    const padding = (4 - (bytes.length % 4)) % 4;
    if (padding) parts.push(Buffer.alloc(padding));
    offset += bytes.length + padding;
    return index;
  };
  const accessor = (
    array: Float32Array | Uint16Array,
    count: number,
    type: string,
    bounds?: { min: number[]; max: number[] },
  ) => {
    const index = accessors.length;
    accessors.push({
      bufferView: view(
        Buffer.from(array.buffer, array.byteOffset, array.byteLength),
      ),
      componentType: array instanceof Uint16Array ? 5123 : 5126,
      count,
      type,
      ...bounds,
    });
    return index;
  };
  const textureFor = (kind: "alpha" | "opaque") => {
    const existing = textureIds.get(kind);
    if (existing !== undefined) return existing;
    const index = textures.length;
    images.push({ bufferView: view(png[kind]), mimeType: "image/png" });
    textures.push({ source: index, sampler: 0 });
    textureIds.set(kind, index);
    return index;
  };
  const geometry = primitives.map((shape) => {
    const [minX, maxX] = (shape.xRange ?? [-2, 2]).map(
      (value) => value * footprintScale,
    );
    const y = (shape.halfHeight ?? 1) * footprintScale;
    const { z } = shape;
    const normalZ = shape.normalZ ?? 1;
    const position = accessor(
      Float32Array.from([minX!, -y, z, maxX!, -y, z, maxX!, y, z, minX!, y, z]),
      4,
      "VEC3",
      { min: [minX!, -y, z], max: [maxX!, y, z] },
    );
    const normal = accessor(
      Float32Array.from([
        0,
        0,
        normalZ,
        0,
        0,
        normalZ,
        0,
        0,
        normalZ,
        0,
        0,
        normalZ,
      ]),
      4,
      "VEC3",
    );
    const uv = accessor(Float32Array.from([0, 0, 1, 0, 1, 1, 0, 1]), 4, "VEC2");
    const colors =
      shape.vertexAlpha === undefined
        ? undefined
        : accessor(
            Float32Array.from(
              Array.from({ length: 4 }, () => [
                1,
                1,
                1,
                shape.vertexAlpha!,
              ]).flat(),
            ),
            4,
            "VEC4",
          );
    const indices = accessor(Uint16Array.from([0, 1, 2, 0, 2, 3]), 6, "SCALAR");
    const material = materials.length;
    materials.push({
      alphaMode: shape.alphaMode,
      alphaCutoff: shape.cutoff ?? 0.5,
      extensions: shape.unlit ? { KHR_materials_unlit: {} } : undefined,
      pbrMetallicRoughness: {
        baseColorFactor: shape.color,
        metallicFactor: 0,
        roughnessFactor: 1,
        ...(shape.texture
          ? { baseColorTexture: { index: textureFor(shape.texture) } }
          : {}),
      },
    });
    return {
      attributes: {
        POSITION: position,
        NORMAL: normal,
        TEXCOORD_0: uv,
        ...(colors === undefined ? {} : { COLOR_0: colors }),
      },
      indices,
      material,
    };
  });

  const json = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      extensionsUsed: ["KHR_materials_unlit"],
      meshes: [{ primitives: geometry }],
      materials,
      buffers: [{ byteLength: offset }],
      bufferViews: views,
      accessors,
      ...(images.length
        ? {
            images,
            textures,
            samplers: [
              { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 },
            ],
          }
        : {}),
    }),
  );
  const jsonPadding = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20);
  const header = Buffer.alloc(20);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + jsonPadding.length + offset, 8);
  header.writeUInt32LE(json.length + jsonPadding.length, 12);
  header.write("JSON", 16);
  const binary = Buffer.alloc(8);
  binary.writeUInt32LE(offset, 0);
  binary.write("BIN\0", 4);
  return Buffer.concat([header, json, jsonPadding, binary, ...parts]);
};

const foreground = (params: URLSearchParams): readonly Primitive[] => {
  switch (params.get("mode")) {
    case "UNLIT":
      return [
        {
          z: 0,
          color: red,
          alphaMode: "OPAQUE",
          unlit: true,
          xRange: [-2, 0],
          normalZ: -1,
        },
        { z: 0, color: red, alphaMode: "OPAQUE", xRange: [0, 2], normalZ: -1 },
      ];
    case "VERTEX_MASK": {
      const factor = 0.8;
      const zero = params.get("vertexAlpha") === "zero";
      const cutoff = Number(params.get("cutoff") ?? 0.5);
      return [
        zero ? 0 : 0.4999 / factor,
        zero ? 1 : 0.5001 / factor,
      ].map<Primitive>((vertexAlpha, side) => ({
        z: 0,
        color: [1, 1, 1, factor],
        alphaMode: "MASK",
        texture: "opaque",
        unlit: true,
        xRange: side ? [0, 2] : [-2, 0],
        vertexAlpha,
        cutoff,
      }));
    }
    case "WARP":
      return [
        { z: 0, color: red, alphaMode: "OPAQUE", unlit: true, xRange: [0, 2] },
      ];
    default: {
      const mode = params.get("mode");
      return [
        {
          z: 0,
          color: params.has("greenFactor") ? [0, 1, 0, 1] : white,
          alphaMode: mode === "MASK" || mode === "BLEND" ? mode : "OPAQUE",
          texture: "alpha",
          unlit: true,
        },
      ];
    }
  }
};

export async function meshAlphaFixture(
  params: URLSearchParams,
): Promise<ReadonlyMap<string, JsonFixture>> {
  const scale = Number(params.get("distance") ?? 3) / 3;
  const marker = params.get("marker") === "1";
  const [alpha, opaque] = await Promise.all([imagePng(64), imagePng(255)]);
  const background: Primitive = marker
    ? {
        z: 1,
        color: blue,
        alphaMode: "OPAQUE",
        unlit: true,
        xRange: [-0.2, 0.2],
        halfHeight: 0.2,
      }
    : {
        z: params.get("mode") === "APPEARANCE" ? 0 : -0.2,
        color: blue,
        alphaMode: "OPAQUE",
        unlit: true,
      };
  const sides = [
    ["background", [background]],
    ["foreground", foreground(params)],
  ] as const;
  const fixtures = new Map<string, JsonFixture>();
  for (const [name, primitives] of sides) {
    fixtures.set(name + ".json", {
      kind: "json",
      body: JSON.stringify({
        asset: { version: "1.1", gltfUpAxis: "Z" },
        geometricError: 0,
        root: {
          boundingVolume: { sphere: [0, 0, 0, Math.hypot(2, 1) * scale + 1.2] },
          geometricError: 0,
          refine: "REPLACE",
          content: { uri: name + ".glb" },
        },
      }),
    });
    fixtures.set(name + ".glb", {
      kind: "binary",
      body: encode(primitives, scale, { alpha, opaque }),
    });
  }
  return fixtures;
}

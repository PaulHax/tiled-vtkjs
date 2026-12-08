import { createRequire } from "node:module";
import { MeshoptEncoder } from "meshoptimizer";

import { translate, type JsonFixture } from "./tilesetJson";

type Marker = readonly [number, number, number];

export const pointMarkers = {
  float: [-2, 0, 0],
  quantized: [-1, 0, 0],
  constant: [0, 0, 0],
  draco: [1, 0, 0],
  gltf: [2, 0, 0],
} as const satisfies Record<string, Marker>;

const binary = (body: Buffer): JsonFixture => ({ kind: "binary", body });
const tileset = (root: object): JsonFixture => ({
  kind: "json",
  body: JSON.stringify({ asset: { version: "1.1" }, geometricError: 10, root }),
});
const contentTile = (
  uri: string,
  center: Marker,
  children = [] as object[],
) => ({
  boundingVolume: { sphere: [...center, 0.45] },
  geometricError: children.length ? 4 : 0,
  refine: "ADD",
  content: { uri },
  children,
});

const pnts = (feature: object, payload: Buffer) => {
  const json = Buffer.from(JSON.stringify(feature));
  const binaryOffset = Math.ceil((28 + json.length) / 8) * 8;
  const output = Buffer.alloc(binaryOffset + Math.ceil(payload.length / 8) * 8);
  output.write("pnts", 0);
  output.writeUInt32LE(1, 4);
  output.writeUInt32LE(output.byteLength, 8);
  output.writeUInt32LE(binaryOffset - 28, 12);
  output.writeUInt32LE(output.byteLength - binaryOffset, 16);
  output.fill(0x20, 28, binaryOffset);
  json.copy(output, 28);
  payload.copy(output, binaryOffset);
  return output;
};

const composite = (leaves: readonly Buffer[]): Buffer => {
  const header = Buffer.alloc(16);
  header.write("cmpt", 0);
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(
    16 + leaves.reduce((total, leaf) => total + leaf.length, 0),
    8,
  );
  header.writeUInt32LE(leaves.length, 12);
  return Buffer.concat([header, ...leaves]);
};

const rawPoint = (
  x: number,
  rgba: readonly [number, number, number, number],
) => {
  const data = Buffer.alloc(28);
  data.writeFloatLE(0.25, 0);
  rgba.forEach((component, index) => data.writeUInt8(component, 12 + index));
  data.writeFloatLE(1, 24);
  return pnts(
    {
      POINTS_LENGTH: 1,
      POSITION: { byteOffset: 0 },
      RGBA: { byteOffset: 12 },
      NORMAL: { byteOffset: 16 },
      RTC_CENTER: [x - 0.25, 0, 0],
    },
    data,
  );
};

const quantized = () => {
  const data = Buffer.alloc(36);
  data.writeFloatLE(-2, 12);
  data.writeFloatLE(1, 24);
  data.writeFloatLE(4, 28);
  data.writeFloatLE(6, 32);
  data.writeUInt16LE(65535, 0);
  data.writeUInt16LE(0x07e0, 6);
  data.writeUInt8(128, 8);
  data.writeUInt8(128, 9);
  return pnts(
    {
      POINTS_LENGTH: 1,
      POSITION_QUANTIZED: { byteOffset: 0 },
      QUANTIZED_VOLUME_OFFSET: { byteOffset: 12 },
      QUANTIZED_VOLUME_SCALE: { byteOffset: 24 },
      NORMAL_OCT16P: { byteOffset: 8 },
      RGB565: { byteOffset: 6 },
    },
    data,
  );
};

type DracoEncodedArray = { GetValue(index: number): number };
type DracoEncoderModule = {
  PointCloudBuilder: new () => {
    AddMetadata(cloud: object, metadata: object): boolean;
    SetMetadataForAttribute(
      cloud: object,
      id: number,
      metadata: object,
    ): boolean;
    AddFloatAttribute(
      cloud: object,
      type: number,
      points: number,
      components: number,
      value: Float32Array,
    ): number;
    AddUInt8Attribute(
      cloud: object,
      type: number,
      points: number,
      components: number,
      value: Uint8Array,
    ): number;
  };
  PointCloud: new () => object;
  Metadata: new () => object;
  MetadataBuilder: new () => {
    AddStringEntry(metadata: object, name: string, value: string): boolean;
  };
  Encoder: new () => {
    EncodePointCloudToDracoBuffer(
      cloud: object,
      deduplicate: boolean,
      result: DracoEncodedArray,
    ): number;
  };
  DracoInt8Array: new () => DracoEncodedArray;
  POSITION: number;
  COLOR: number;
  destroy(value: object): void;
};

const encodedPoint = async (actualPoints = 1, withMetadata = false) => {
  const require = createRequire(import.meta.url);
  const { createEncoderModule } = require("draco3dgltf") as {
    createEncoderModule(): Promise<DracoEncoderModule>;
  };
  const draco = await createEncoderModule();
  const builder = new draco.PointCloudBuilder();
  const cloud = new draco.PointCloud();
  const encoder = new draco.Encoder();
  const storage = new draco.DracoInt8Array();
  const metadataBuilder = new draco.MetadataBuilder();
  const geometryMetadata = new draco.Metadata();
  const attributeMetadata = new draco.Metadata();
  try {
    const position = builder.AddFloatAttribute(
      cloud,
      draco.POSITION,
      actualPoints,
      3,
      Float32Array.of(1, 0, 0, 1.2, 0, 0).subarray(0, actualPoints * 3),
    );
    const color = builder.AddUInt8Attribute(
      cloud,
      draco.COLOR,
      actualPoints,
      3,
      Uint8Array.of(255, 255, 0, 255, 255, 0).subarray(0, actualPoints * 3),
    );
    if (withMetadata) {
      metadataBuilder.AddStringEntry(geometryMetadata, "source", "fixture");
      metadataBuilder.AddStringEntry(attributeMetadata, "channel", "color");
      builder.AddMetadata(cloud, geometryMetadata);
      builder.SetMetadataForAttribute(cloud, color, attributeMetadata);
    }
    const count = encoder.EncodePointCloudToDracoBuffer(cloud, false, storage);
    if (count <= 0) throw new Error("Could not encode Draco point fixture");
    return pnts(
      {
        POINTS_LENGTH: 1,
        extensions: {
          "3DTILES_draco_point_compression": {
            byteOffset: 0,
            byteLength: count,
            properties: { POSITION: position, RGB: color },
          },
        },
      },
      Buffer.from(
        Uint8Array.from({ length: count }, (_, index) =>
          storage.GetValue(index),
        ),
      ),
    );
  } finally {
    for (const value of [
      attributeMetadata,
      geometryMetadata,
      metadataBuilder,
      storage,
      encoder,
      cloud,
      builder,
    ])
      draco.destroy(value);
  }
};

const glb = (json: object, bin: Buffer): Buffer => {
  const bytes = Buffer.from(JSON.stringify(json));
  const end = 20 + Math.ceil(bytes.length / 4) * 4;
  const binLength = Math.ceil(bin.length / 4) * 4;
  const output = Buffer.alloc(end + 8 + binLength);
  output.write("glTF", 0);
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(end - 20, 12);
  output.write("JSON", 16);
  output.fill(0x20, 20, end);
  bytes.copy(output, 20);
  output.writeUInt32LE(binLength, end);
  output.writeUInt32LE(0x004e4942, end + 4);
  bin.copy(output, end + 8);
  return output;
};

export const pointGlb = async (transparent = false) => {
  await MeshoptEncoder.ready;
  const base = Buffer.alloc(16);
  base.writeInt16LE(32767, 8);
  const compressed = Buffer.from(MeshoptEncoder.encodeVertexBuffer(base, 2, 8));
  // Include the unselected black point. An indexed POINTS primitive must
  // render only the index that references the magenta vertex.
  const color = Buffer.from([
    0,
    0,
    0,
    255,
    255,
    0,
    255,
    transparent ? 128 : 255,
  ]);
  const index = Buffer.from([1, 0, 0, 0]);
  const data = Buffer.concat([base, color, index, compressed]);
  const alphaMode = transparent ? "BLEND" : "OPAQUE";
  return glb(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [1, 0, 0] }],
      meshes: [
        {
          primitives: [
            {
              mode: 0,
              attributes: { POSITION: 0, COLOR_0: 1 },
              indices: 2,
              material: 0,
            },
          ],
        },
      ],
      materials: [{ alphaMode }],
      extensionsUsed: ["KHR_mesh_quantization", "EXT_meshopt_compression"],
      extensionsRequired: ["KHR_mesh_quantization", "EXT_meshopt_compression"],
      buffers: [{ byteLength: data.length }],
      bufferViews: [
        {
          buffer: 0,
          byteLength: base.length,
          byteStride: 8,
          target: 34962,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: 28,
              byteLength: compressed.length,
              byteStride: 8,
              count: 2,
              mode: "ATTRIBUTES",
              filter: "NONE",
            },
          },
        },
        { buffer: 0, byteOffset: 16, byteLength: color.length, target: 34962 },
        { buffer: 0, byteOffset: 24, byteLength: 2, target: 34963 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5122,
          normalized: true,
          count: 2,
          type: "VEC3",
          min: [0, 0, 0],
          max: [32767, 0, 0],
        },
        {
          bufferView: 1,
          componentType: 5121,
          normalized: true,
          count: 2,
          type: "VEC4",
        },
        { bufferView: 2, componentType: 5123, count: 1, type: "SCALAR" },
      ],
    },
    data,
  );
};

export const pointTilesFixtures = async (): Promise<
  Map<string, JsonFixture>
> => {
  const { float, quantized: quant, constant, draco, gltf } = pointMarkers;
  const pointFiles = new Map<string, JsonFixture>([
    [
      "/point-layout/tileset.json",
      tileset({
        boundingVolume: { sphere: [0, 0, 0, 3] },
        geometricError: 10,
        refine: "ADD",
        children: [
          contentTile("float.pnts", float),
          contentTile("quant.pnts", quant),
          {
            ...contentTile("constant.pnts", constant),
            transform: translate(0, 0, 0),
          },
          contentTile("draco.pnts", draco),
          contentTile("meshopt.glb", gltf),
        ],
      }),
    ],
    ["/point-layout/float.pnts", binary(rawPoint(float[0], [255, 0, 0, 255]))],
    ["/point-layout/quant.pnts", binary(quantized())],
    [
      "/point-layout/constant.pnts",
      binary(
        pnts(
          {
            POINTS_LENGTH: 1,
            POSITION: { byteOffset: 0 },
            CONSTANT_RGBA: [0, 0, 255, 255],
          },
          Buffer.alloc(12),
        ),
      ),
    ],
    ["/point-layout/draco.pnts", binary(await encodedPoint(1, true))],
    [
      "/point-count/tileset.json",
      tileset(contentTile("mismatched.pnts", draco)),
    ],
    ["/point-count/mismatched.pnts", binary(await encodedPoint(2))],
    ["/point-layout/meshopt.glb", binary(await pointGlb())],
    [
      "/point-add/tileset.json",
      tileset({
        ...contentTile("root.pnts", float, [contentTile("near.glb", gltf)]),
        boundingVolume: { sphere: [0, 0, 0, 3] },
      }),
    ],
    ["/point-add/root.pnts", binary(rawPoint(float[0], [255, 0, 0, 255]))],
    ["/point-add/near.glb", binary(await pointGlb())],
    ["/point-alpha/tileset.json", tileset(contentTile("rgba.pnts", [0, 0, 0]))],
    ["/point-alpha/rgba.pnts", binary(rawPoint(0, [255, 0, 0, 128]))],
    ["/point-alpha/meshopt.json", tileset(contentTile("alpha.glb", [2, 0, 0]))],
    ["/point-alpha/alpha.glb", binary(await pointGlb(true))],
  ]);
  pointFiles.set(
    "/point-composite/tileset.json",
    tileset({
      ...contentTile("nested.cmpt", float),
      boundingVolume: { sphere: [0, 0, 0, 3] },
    }),
  );
  pointFiles.set(
    "/point-composite/nested.cmpt",
    binary(
      composite([
        rawPoint(float[0], [255, 0, 0, 255]),
        composite([quantized()]),
      ]),
    ),
  );
  pointFiles.set(
    "/point-composite/bad.json",
    tileset(contentTile("bad.cmpt", float)),
  );
  const corrupt = pnts(
    { POINTS_LENGTH: 1, POSITION: { byteOffset: 200 } },
    Buffer.alloc(12),
  );
  pointFiles.set("/point-composite/bad.cmpt", binary(composite([corrupt])));
  return pointFiles;
};

import { createRequire } from "node:module";

import type { JsonFixture } from "./tilesetJson";

const schema = {
  id: "buildings",
  classes: {
    building: {
      properties: {
        name: { type: "STRING" },
        floors: { type: "SCALAR", componentType: "UINT16" },
        visible: { type: "BOOLEAN" },
        parcels: { type: "SCALAR", componentType: "UINT8", array: true },
        height: {
          type: "SCALAR",
          componentType: "UINT16",
          scale: 0.5,
          offset: 2,
        },
        use: { type: "ENUM", enumType: "buildingUse" },
        unlistedUse: { type: "ENUM", enumType: "buildingUse" },
        potentialUses: {
          type: "ENUM",
          enumType: "buildingUse",
          array: true,
          count: 2,
        },
        region: { type: "STRING", default: "historic" },
      },
    },
  },
  enums: {
    buildingUse: {
      valueType: "UINT8",
      values: [
        { name: "retail", value: 1 },
        { name: "housing", value: 2 },
      ],
    },
  },
};

export const tilesetMetadata = {
  url: "/feature-metadata/tileset.json",
  schema: "/feature-metadata/schema.json",
  marker: [0, 0, 0] as const,
};

export const metadataFixtures = (): Map<string, JsonFixture> => {
  const buffer = Buffer.alloc(104);
  const positions = [-1, 0, -1, 1, 0, -1, 0, 0, 1];
  positions.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  for (const i of [36, 40, 44]) buffer.writeUInt8(1, i);
  buffer.write("oldcourthouse", 48, "utf8");
  for (const [i, value] of [0, 3, 13].entries())
    buffer.writeUInt32LE(value, 64 + i * 4);
  buffer.writeUInt16LE(3, 76);
  buffer.writeUInt16LE(12, 78);
  buffer.writeUInt8(0b10, 80);
  buffer.set([4, 9, 12], 81);
  buffer.set([0, 1, 3], 84);
  buffer.writeUInt16LE(7, 88);
  buffer.writeUInt16LE(36, 90);
  buffer.set([1, 2], 92);
  buffer.set([1, 255], 94);
  buffer.set([1, 2, 2, 255], 96);
  const gltf = {
    asset: { version: "2.0", copyright: "Mesh survey" },
    extensionsUsed: [
      "EXT_structural_metadata",
      "EXT_mesh_features",
      "KHR_materials_unlit",
    ],
    extensions: {
      EXT_structural_metadata: {
        schemaUri: "schema.json",
        propertyTables: [
          {
            class: "building",
            count: 2,
            properties: {
              name: { values: 2, stringOffsets: 3 },
              floors: { values: 4 },
              visible: { values: 5 },
              parcels: { values: 6, arrayOffsets: 7, arrayOffsetType: "UINT8" },
              height: { values: 8 },
              use: { values: 9 },
              unlistedUse: { values: 10 },
              potentialUses: { values: 11 },
            },
          },
        ],
      },
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, _FEATURE_ID_0: 1 },
            material: 0,
            extensions: {
              EXT_mesh_features: {
                featureIds: [
                  { featureCount: 2, attribute: 0, propertyTable: 0 },
                ],
              },
            },
          },
        ],
      },
    ],
    materials: [
      {
        doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] },
        extensions: { KHR_materials_unlit: {} },
      },
    ],
    buffers: [
      {
        byteLength: buffer.length,
        uri:
          "data:application/octet-stream;base64," + buffer.toString("base64"),
      },
    ],
    bufferViews: [
      [0, 36],
      [36, 12],
      [48, 13],
      [64, 12],
      [76, 4],
      [80, 1],
      [81, 3],
      [84, 3],
      [88, 4],
      [92, 2],
      [94, 2],
      [96, 4],
    ].map(([byteOffset, byteLength], index) => ({
      buffer: 0,
      byteOffset,
      byteLength,
      ...(index === 1 ? { byteStride: 4 } : {}),
    })),
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-1, 0, -1],
        max: [1, 0, 1],
      },
      { bufferView: 1, componentType: 5121, count: 3, type: "SCALAR" },
    ],
  };
  const entries = [
    [
      tilesetMetadata.url,
      {
        asset: { version: "1.1", copyright: "City data" },
        extras: {
          attribution: [
            { text: "Planning office", url: "https://example.test/maps" },
            { text: "Local archive", url: "javascript:alert(1)" },
          ],
        },
        geometricError: 0,
        root: {
          refine: "REPLACE",
          boundingVolume: { sphere: [0, 0, 0, 2] },
          geometricError: 0,
          content: { uri: "featured.gltf" },
        },
      },
    ],
    [tilesetMetadata.schema, schema],
    ["/feature-metadata/featured.gltf", gltf],
  ] as const;
  return new Map(
    entries.map(([path, value]) => [
      path,
      { kind: "json", body: JSON.stringify(value) },
    ]),
  );
};

const atLeast = (value: number, multiple: number) =>
  Math.ceil(value / multiple) * multiple;
const section = (value: unknown, start: number, multiple: number) => {
  const json = Buffer.from(JSON.stringify(value));
  const bytes = Buffer.alloc(
    atLeast(start + json.length, multiple) - start,
    0x20,
  );
  json.copy(bytes);
  return bytes;
};

const wrapped = (
  type: "b3dm" | "pnts",
  feature: object,
  featureBinary: Buffer,
  batch: object,
  batchBinary: Buffer,
  content: Buffer,
) => {
  const featureJson = section(feature, 28, 8);
  const startOfBatch = 28 + featureJson.length + featureBinary.length;
  const batchJson = section(batch, startOfBatch, 8);
  const header = Buffer.alloc(28);
  header.write(type);
  for (const [index, length] of [
    1,
    startOfBatch + batchJson.length + batchBinary.length + content.length,
    featureJson.length,
    featureBinary.length,
    batchJson.length,
    batchBinary.length,
  ].entries())
    header.writeUInt32LE(length, 4 + index * 4);
  return Buffer.concat([
    header,
    featureJson,
    featureBinary,
    batchJson,
    batchBinary,
    content,
  ]);
};

function binaryGlb(document: object, meshBody: Buffer): Buffer {
  const meshJson = section(document, 28, 8);
  const glbHeader = Buffer.alloc(20);
  const binHeader = Buffer.alloc(8);
  glbHeader.write("glTF");
  glbHeader.writeUInt32LE(2, 4);
  glbHeader.writeUInt32LE(28 + meshJson.length + meshBody.length, 8);
  glbHeader.writeUInt32LE(meshJson.length, 12);
  glbHeader.write("JSON", 16);
  binHeader.writeUInt32LE(meshBody.length, 0);
  binHeader.write("BIN", 4);
  return Buffer.concat([glbHeader, meshJson, binHeader, meshBody]);
}

export const legacyMetadata = {
  mesh: "/metadata-b3dm/tileset.json",
  point: "/metadata-pnts/tileset.json",
  meshHierarchy: "/metadata-b3dm-hierarchy/tileset.json",
  pointHierarchy: "/metadata-pnts-hierarchy/tileset.json",
  marker: [0, 0, 0] as const,
};

export const legacyMetadataFixtures = (): Map<string, JsonFixture> => {
  const properties = {
    family: ["office", "warehouse"],
    address: { byteOffset: 0, type: "SCALAR", componentType: "UNSIGNED_SHORT" },
  };
  const values = Buffer.alloc(8);
  values.writeUInt16LE(12, 0);
  values.writeUInt16LE(37, 2);
  const meshBody = Buffer.alloc(48);
  for (const [i, axis] of [-1, 0, -1, 1, 0, -1, 0, 0, 1].entries())
    meshBody.writeFloatLE(axis, i * 4);
  for (const offset of [36, 40, 44]) meshBody.writeUInt8(1, offset);
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0, _BATCHID: 1 }, material: 0 }],
      },
    ],
    materials: [
      {
        doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] },
        extensions: { KHR_materials_unlit: {} },
      },
    ],
    extensionsUsed: ["KHR_materials_unlit"],
    buffers: [{ byteLength: meshBody.length }],
    bufferViews: [
      { buffer: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 12, byteStride: 4 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-1, 0, -1],
        max: [1, 0, 1],
      },
      { bufferView: 1, componentType: 5121, count: 3, type: "SCALAR" },
    ],
  };
  const glb = binaryGlb(doc, meshBody);
  const b3dm = (table: object) =>
    wrapped("b3dm", { BATCH_LENGTH: 2 }, Buffer.alloc(0), table, values, glb);

  const pointBinary = Buffer.alloc(24);
  pointBinary.writeUInt16LE(1, 12);
  const pnts = (table: object) =>
    wrapped(
      "pnts",
      {
        POINTS_LENGTH: 1,
        POSITION: { byteOffset: 0 },
        CONSTANT_RGBA: [255, 0, 0, 255],
        BATCH_LENGTH: 2,
        BATCH_ID: { byteOffset: 12 },
      },
      pointBinary,
      table,
      values,
      Buffer.alloc(0),
    );
  const propertiesWithHierarchy = {
    ...properties,
    extensions: {
      "3DTILES_batch_table_hierarchy": {
        instancesLength: 2,
        classIds: [0, 0],
        classes: [
          {
            name: "building",
            length: 2,
            instances: { roof: ["tile", "steel"] },
          },
        ],
      },
    },
  };
  const entries = new Map<string, JsonFixture>();
  for (const [url, name, body] of [
    [legacyMetadata.mesh, "featured.b3dm", b3dm(properties)],
    [legacyMetadata.point, "featured.pnts", pnts(properties)],
    [
      legacyMetadata.meshHierarchy,
      "featured.b3dm",
      b3dm(propertiesWithHierarchy),
    ],
    [
      legacyMetadata.pointHierarchy,
      "featured.pnts",
      pnts(propertiesWithHierarchy),
    ],
  ] as const) {
    entries.set(url, {
      kind: "json",
      body: JSON.stringify({
        asset: { version: "1.0" },
        geometricError: 0,
        root: {
          refine: "REPLACE",
          boundingVolume: { sphere: [0, 0, 0, 2] },
          geometricError: 0,
          content: { uri: name },
        },
      }),
    });
    entries.set(new URL(name, "http://localhost" + url).pathname, {
      kind: "binary",
      body,
    });
  }
  return entries;
};

export const dracoBatchMetadata = {
  url: "/metadata-draco/tileset.json",
  ambiguous: "/metadata-draco/ambiguous.json",
  markers: {
    west: [-2, 0, 0],
    center: [0, 0, 0],
    east: [2, 0, 0],
  },
  names: ["offices", "warehouse", "apartments"],
} as const;

type DracoByteArray = { GetValue(index: number): number };
type DracoMeshEncoder = {
  Mesh: new () => object;
  MeshBuilder: new () => {
    AddFacesToMesh(mesh: object, faces: number, indices: Uint32Array): boolean;
    AddFloatAttributeToMesh(
      mesh: object,
      type: number,
      vertices: number,
      components: number,
      values: Float32Array,
    ): number;
  };
  Encoder: new () => {
    SetAttributeQuantization(type: number, bits: number): void;
    EncodeMeshToDracoBuffer(mesh: object, output: DracoByteArray): number;
  };
  DracoInt8Array: new () => DracoByteArray;
  POSITION: number;
  GENERIC: number;
  destroy(value: object): void;
};

function encodeBatchTile(draco: DracoMeshEncoder, middleId: number): Buffer {
  const builder = new draco.MeshBuilder();
  const mesh = new draco.Mesh();
  const encoder = new draco.Encoder();
  const output = new draco.DracoInt8Array();
  try {
    builder.AddFacesToMesh(mesh, 3, Uint32Array.of(0, 1, 2, 3, 4, 5, 6, 7, 8));
    const position = builder.AddFloatAttributeToMesh(
      mesh,
      draco.POSITION,
      9,
      3,
      Float32Array.from(
        [-2, 0, 2].flatMap((x) => [
          x - 0.75,
          0,
          -0.75,
          x + 0.75,
          0,
          -0.75,
          x,
          0,
          0.75,
        ]),
      ),
    );
    const batch = builder.AddFloatAttributeToMesh(
      mesh,
      draco.GENERIC,
      9,
      1,
      Float32Array.of(0, 0, 0, middleId, middleId, middleId, 2, 2, 2),
    );
    // Twelve bits over [0, 2] cannot represent 1 exactly.
    encoder.SetAttributeQuantization(draco.GENERIC, 12);
    const length = encoder.EncodeMeshToDracoBuffer(mesh, output);
    if (length <= 0 || position < 0 || batch < 0)
      throw new Error("Could not encode Draco batch metadata fixture");
    const bytes = Buffer.alloc(atLeast(length, 8));
    for (let index = 0; index < length; index++)
      bytes[index] = output.GetValue(index);
    const doc = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [
            {
              indices: 2,
              attributes: { POSITION: 0, _BATCHID: 1 },
              extensions: {
                KHR_draco_mesh_compression: {
                  bufferView: 0,
                  attributes: { POSITION: position, _BATCHID: batch },
                },
              },
              material: 0,
            },
          ],
        },
      ],
      materials: [
        {
          doubleSided: true,
          pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] },
          extensions: { KHR_materials_unlit: {} },
        },
      ],
      extensionsUsed: ["KHR_draco_mesh_compression", "KHR_materials_unlit"],
      extensionsRequired: ["KHR_draco_mesh_compression"],
      buffers: [{ byteLength: bytes.length }],
      bufferViews: [{ buffer: 0, byteLength: length }],
      accessors: [
        {
          type: "VEC3",
          componentType: 5126,
          count: 9,
          min: [-2.75, 0, -0.75],
          max: [2.75, 0, 0.75],
        },
        { type: "SCALAR", componentType: 5126, count: 9 },
        { type: "SCALAR", componentType: 5123, count: 9 },
      ],
    };
    return wrapped(
      "b3dm",
      { BATCH_LENGTH: 3 },
      Buffer.alloc(0),
      { name: dracoBatchMetadata.names },
      Buffer.alloc(0),
      binaryGlb(doc, bytes),
    );
  } finally {
    for (const resource of [output, encoder, mesh, builder])
      draco.destroy(resource);
  }
}

export async function dracoBatchMetadataFixtures(): Promise<
  Map<string, JsonFixture>
> {
  const require = createRequire(import.meta.url);
  const { createEncoderModule } = require("draco3dgltf") as {
    createEncoderModule(): Promise<DracoMeshEncoder>;
  };
  const draco = await createEncoderModule();
  return new Map<string, JsonFixture>([
    [dracoBatchMetadata.url, manifest("batch.b3dm")],
    [dracoBatchMetadata.ambiguous, manifest("ambiguous.b3dm")],
    [
      "/metadata-draco/batch.b3dm",
      { kind: "binary", body: encodeBatchTile(draco, 1) },
    ],
    [
      "/metadata-draco/ambiguous.b3dm",
      { kind: "binary", body: encodeBatchTile(draco, 0.5) },
    ],
  ]);
}

function manifest(uri: string): JsonFixture {
  return {
    kind: "json",
    body: JSON.stringify({
      asset: { version: "1.0" },
      geometricError: 0,
      root: {
        refine: "REPLACE",
        boundingVolume: { sphere: [0, 0, 0, 3] },
        geometricError: 0,
        content: { uri },
      },
    }),
  };
}

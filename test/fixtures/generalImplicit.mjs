import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const tileSamples = [
  { point: [-1.68, -0.48, 0.55], channel: 0 },
  { point: [-1.28, -0.48, 0.55], channel: 1 },
  { point: [2.0, -0.48, 0.1], channel: 2 },
];

export const tileContentPaths = [
  "left/content/red/2/2/1/2",
  "left/content/green/2/2/1/2",
  "right/content/0/0/0",
];
export const externalBufferPath = "left/subtrees/availability";
export const childSubtreePath = "left/subtrees/2/2/1/2";
export const octreeRootPath = "left/subtrees/0/0/0/0";
export const quadtreeRootPath = "right/subtrees/0/0/0";

const box = (x, y, z) => ({
  box: [0, 0, 0, x, 0, 0, 0, y, 0, 0, 0, z],
});
const translated = (x) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];

export const generalImplicitDocument = () => ({
  asset: { version: "1.1" },
  geometricError: 16,
  root: {
    refine: "REPLACE",
    geometricError: 8,
    boundingVolume: box(4, 2, 2),
    children: [
      {
        boundingVolume: box(2, 2, 2),
        transform: translated(-2),
        geometricError: 4,
        contents: [
          { uri: "left/content/red/{level}/{x}/{y}/{z}" },
          { uri: "left/content/green/{level}/{x}/{y}/{z}" },
        ],
        implicitTiling: {
          subdivisionScheme: "OCTREE",
          subtreeLevels: 2,
          availableLevels: 3,
          subtrees: { uri: "left/subtrees/{level}/{x}/{y}/{z}" },
        },
      },
      {
        boundingVolume: box(2, 2, 2),
        transform: translated(2),
        geometricError: 0,
        content: { uri: "right/content/{level}/{x}/{y}" },
        implicitTiling: {
          subdivisionScheme: "QUADTREE",
          subtreeLevels: 1,
          availableLevels: 1,
          subtrees: { uri: "right/subtrees/{level}/{x}/{y}" },
        },
      },
    ],
  },
});

const aligned = (size, bytes) => Math.ceil(size / bytes) * bytes;
const paddedJson = (value, alignment) => {
  const json = Buffer.from(JSON.stringify(value), "utf8");
  const result = Buffer.alloc(aligned(json.length, alignment), 0x20);
  json.copy(result);
  return result;
};

const binarySubtree = (json, buffer) => {
  const encoded = paddedJson(json, 8);
  const header = Buffer.alloc(24);
  header.write("subt");
  header.writeUInt32LE(1, 4);
  header.writeBigUInt64LE(BigInt(encoded.length), 8);
  header.writeBigUInt64LE(BigInt(buffer.length), 16);
  return Buffer.concat([header, encoded, buffer]);
};

const quadGlb = ([x, y, z], color) => {
  // glTF's Y-up vertices become tileset-local Z-up coordinates.
  const vertices = [
    x - 0.12,
    z,
    -y + 0.18,
    x + 0.12,
    z,
    -y + 0.18,
    x + 0.12,
    z,
    -y - 0.18,
    x - 0.12,
    z,
    -y - 0.18,
  ].map(Math.fround);
  const body = Buffer.alloc(60);
  vertices.forEach((value, index) => body.writeFloatLE(value, index * 4));
  [0, 1, 2, 0, 2, 3].forEach((value, index) =>
    body.writeUInt16LE(value, 48 + index * 2),
  );
  const limits = [0, 1, 2].map((axis) =>
    vertices.filter((_, index) => index % 3 === axis),
  );
  const json = paddedJson(
    {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0 }, indices: 1, material: 0 },
          ],
        },
      ],
      materials: [
        {
          doubleSided: true,
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: { baseColorFactor: color },
        },
      ],
      buffers: [{ byteLength: body.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 48, target: 34962 },
        { buffer: 0, byteOffset: 48, byteLength: 12, target: 34963 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 4,
          type: "VEC3",
          min: limits.map((values) => Math.min(...values)),
          max: limits.map((values) => Math.max(...values)),
        },
        { bufferView: 1, componentType: 5123, count: 6, type: "SCALAR" },
      ],
    },
    4,
  );
  const header = Buffer.alloc(20);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + body.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.write("JSON", 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(body.length);
  binHeader.write("BIN\0", 4);
  return Buffer.concat([header, json, binHeader, body]);
};

export const writeGeneralImplicitFixture = async (directory, singleStream) => {
  const document = generalImplicitDocument();
  if (singleStream !== undefined) {
    const { contents, ...left } = document.root.children[0];
    document.root.children[0] = { ...left, content: contents[singleStream] };
  }
  const streams = (...availability) =>
    singleStream === undefined ? availability : [availability[singleStream]];
  const absent = { constant: 0 };
  const present = { constant: 1 };
  const external = Buffer.alloc(16);
  // The first parsed subtree reaches octant 5, then global coordinates 2/1/2 (Morton 42).
  external[0] = 0b01000001;
  external[8 + 5] = 1 << 2;
  const branch = {
    buffers: [{ uri: "../../../availability", byteLength: external.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 2 },
      { buffer: 0, byteOffset: 8, byteLength: 8 },
    ],
    tileAvailability: { bitstream: 0, availableCount: 2 },
    contentAvailability: streams(absent, absent),
    childSubtreeAvailability: { bitstream: 1, availableCount: 1 },
  };
  const leaf = binarySubtree(
    {
      buffers: [{ byteLength: 8 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 2 }],
      tileAvailability: { bitstream: 0, availableCount: 1 },
      contentAvailability: streams(
        { bitstream: 0, availableCount: 1 },
        { bitstream: 0, availableCount: 1 },
      ),
      childSubtreeAvailability: absent,
    },
    Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
  );
  const right = {
    tileAvailability: present,
    contentAvailability: [present],
    childSubtreeAvailability: absent,
  };
  const files = {
    "tileset.json": JSON.stringify(document),
    [octreeRootPath]: JSON.stringify(branch),
    [externalBufferPath]: external,
    [childSubtreePath]: leaf,
    [quadtreeRootPath]: JSON.stringify(right),
    [tileContentPaths[0]]: quadGlb([0.32, -0.48, 0.55], [1, 0, 0, 1]),
    [tileContentPaths[1]]: quadGlb([0.72, -0.48, 0.55], [0, 1, 0, 1]),
    [tileContentPaths[2]]: quadGlb([0, -0.48, 0.1], [0, 0, 1, 1]),
  };
  await Promise.all(
    Object.entries(files).map(async ([relative, body]) => {
      const path = join(directory, relative);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    }),
  );
};

import sharp from "sharp";

export const checkerGlb = async (dataLength = 40): Promise<Buffer> => {
  const dimension = 8;
  const rgba = Buffer.alloc(dimension * dimension * 4);
  for (let y = 0; y < dimension; y += 1)
    for (let x = 0; x < dimension; x += 1) {
      const sample = (x + y) % 2 ? 255 : 0;
      rgba.fill(sample, (y * dimension + x) * 4, (y * dimension + x) * 4 + 3);
      rgba[(y * dimension + x) * 4 + 3] = 255;
    }
  const png = await sharp(rgba, {
    raw: { width: dimension, height: dimension, channels: 4 },
  })
    .png()
    .toBuffer();
  const vertexPositions = Float32Array.of(
    -2,
    0,
    0,
    2,
    0,
    0,
    2,
    0,
    dataLength,
    -2,
    0,
    dataLength,
  );
  const textureCoordinates = Float32Array.of(
    0,
    0,
    4,
    0,
    4,
    dataLength,
    0,
    dataLength,
  );
  const indexData = Uint16Array.of(0, 2, 1, 0, 3, 2);
  const pieces = [
    Buffer.from(vertexPositions.buffer),
    Buffer.from(textureCoordinates.buffer),
    Buffer.from(indexData.buffer),
    png,
  ];
  const renderViews: { buffer: 0; byteOffset: number; byteLength: number }[] =
    [];
  let cursor = 0;
  const alignedParts = pieces.map((piece) => {
    renderViews.push({
      buffer: 0,
      byteOffset: cursor,
      byteLength: piece.length,
    });
    const padding = (4 - (piece.length % 4)) % 4;
    cursor += piece.length + padding;
    return Buffer.concat([piece, Buffer.alloc(padding)]);
  });
  const binary = Buffer.concat(alignedParts);
  const documentJson = {
    asset: { version: "2.0" },
    extensionsUsed: ["KHR_materials_unlit"],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
        extensions: { KHR_materials_unlit: {} },
      },
    ],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [
      { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
    ],
    images: [{ bufferView: 3, mimeType: "image/png" }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: "VEC3",
        min: [-2, 0, 0],
        max: [2, 0, dataLength],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC2" },
      { bufferView: 2, componentType: 5123, count: 6, type: "SCALAR" },
    ],
    bufferViews: renderViews,
    buffers: [{ byteLength: binary.length }],
  };
  const encoded = Buffer.from(JSON.stringify(documentJson));
  const paddedJson = Buffer.concat([
    encoded,
    Buffer.alloc((4 - (encoded.length % 4)) % 4, 0x20),
  ]);
  const prefix = Buffer.alloc(20);
  prefix.writeUInt32LE(0x46546c67, 0);
  prefix.writeUInt32LE(2, 4);
  prefix.writeUInt32LE(28 + paddedJson.length + binary.length, 8);
  prefix.writeUInt32LE(paddedJson.length, 12);
  prefix.writeUInt32LE(0x4e4f534a, 16);
  const binaryChunkHeader = Buffer.alloc(8);
  binaryChunkHeader.writeUInt32LE(binary.length, 0);
  binaryChunkHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([prefix, paddedJson, binaryChunkHeader, binary]);
};

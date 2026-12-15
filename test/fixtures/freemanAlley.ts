export const FREEMAN_ALLEY_FLOOR: readonly [number, number, number] = [
  255, 0, 255,
];

type QuadGeometry = Readonly<{
  corners: readonly (readonly [number, number, number])[];
  normal: readonly [number, number, number];
  color: readonly [number, number, number, number];
}>;

const lowerBound = -0.6;
const topEdge = lowerBound + 10;
const halfSize = 3;
const spanLength = 20;

// glTF basis vectors point east, up and south.
const quads: readonly QuadGeometry[] = [
  {
    corners: [
      [-halfSize, lowerBound, spanLength],
      [halfSize, lowerBound, spanLength],
      [halfSize, lowerBound, -spanLength],
      [-halfSize, lowerBound, -spanLength],
    ],
    normal: [0, 1, 0],
    color: [1, 0, 1, 1],
  },
  ...[-halfSize, halfSize].map(
    (localX): QuadGeometry => ({
      corners: [
        [localX, lowerBound, spanLength],
        [localX, lowerBound, -spanLength],
        [localX, topEdge, -spanLength],
        [localX, topEdge, spanLength],
      ],
      normal: [-Math.sign(localX), 0, 0],
      color: [1, 1, 0, 1],
    }),
  ),
];

const alleyModel = (): Buffer => {
  const pieces: Buffer[] = [];
  const renderViews: { buffer: 0; byteOffset: number; byteLength: number }[] =
    [];
  const attributeAccessors: object[] = [];
  let cursor = 0;
  const attribute = (
    items: Float32Array | Uint16Array,
    kind: string,
    extent?: { min: number[]; max: number[] },
  ) => {
    const byteView = Buffer.from(
      items.buffer,
      items.byteOffset,
      items.byteLength,
    );
    renderViews.push({
      buffer: 0,
      byteOffset: cursor,
      byteLength: byteView.length,
    });
    pieces.push(byteView);
    cursor += byteView.length;
    attributeAccessors.push({
      bufferView: renderViews.length - 1,
      componentType: items instanceof Uint16Array ? 5123 : 5126,
      count: items.length / (kind === "SCALAR" ? 1 : kind === "VEC2" ? 2 : 3),
      type: kind,
      ...extent,
    });
    return attributeAccessors.length - 1;
  };
  const primitives = quads.map(
    ({ corners: cornerPoints, normal }, surfaceMaterial) => {
      const xCoordinates = cornerPoints.map((corner) => corner[0]);
      const ys = cornerPoints.map((corner) => corner[1]);
      const zs = cornerPoints.map((corner) => corner[2]);
      return {
        attributes: {
          POSITION: attribute(Float32Array.from(cornerPoints.flat()), "VEC3", {
            min: [Math.min(...xCoordinates), Math.min(...ys), Math.min(...zs)],
            max: [Math.max(...xCoordinates), Math.max(...ys), Math.max(...zs)],
          }),
          NORMAL: attribute(
            Float32Array.from(cornerPoints.flatMap(() => normal)),
            "VEC3",
          ),
          TEXCOORD_0: attribute(
            Float32Array.from([0, 0, 1, 0, 1, 1, 0, 1]),
            "VEC2",
          ),
        },
        // Draw both windings to expose each side.
        indices: attribute(
          Uint16Array.from([0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2]),
          "SCALAR",
        ),
        material: surfaceMaterial,
      };
    },
  );
  const documentJson = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives }],
      materials: quads.map(({ color: shade }) => ({
        extensions: { KHR_materials_unlit: {} },
        pbrMetallicRoughness: {
          baseColorFactor: shade,
          metallicFactor: 0,
          roughnessFactor: 1,
        },
      })),
      buffers: [{ byteLength: cursor }],
      bufferViews: renderViews,
      accessors: attributeAccessors,
    }),
  );
  const metadataChunk = Buffer.concat([
    documentJson,
    Buffer.alloc((4 - (documentJson.length % 4)) % 4, 0x20),
  ]);
  const binaryData = Buffer.concat([
    ...pieces,
    Buffer.alloc((4 - (cursor % 4)) % 4),
  ]);
  const prefix = Buffer.alloc(20);
  prefix.write("glTF");
  prefix.writeUInt32LE(2, 4);
  prefix.writeUInt32LE(28 + metadataChunk.length + binaryData.length, 8);
  prefix.writeUInt32LE(metadataChunk.length, 12);
  prefix.write("JSON", 16);
  const bufferHeader = Buffer.alloc(8);
  bufferHeader.writeUInt32LE(binaryData.length, 0);
  bufferHeader.write("BIN\0", 4);
  return Buffer.concat([prefix, metadataChunk, bufferHeader, binaryData]);
};

export const freemanAlleyB3dm = (): Buffer => {
  const modelBytes = alleyModel();
  const mapFeature = Buffer.from(JSON.stringify({ BATCH_LENGTH: 0 }));
  const featureTable = Buffer.concat([
    mapFeature,
    Buffer.alloc((8 - ((28 + mapFeature.length) % 8)) % 8, 0x20),
  ]);
  const prefix = Buffer.alloc(28);
  prefix.write("b3dm");
  prefix.writeUInt32LE(1, 4);
  prefix.writeUInt32LE(28 + featureTable.length + modelBytes.length, 8);
  prefix.writeUInt32LE(featureTable.length, 12);
  return Buffer.concat([prefix, featureTable, modelBytes]);
};

export const freemanAlleyTileset = (tileContent: string) => ({
  asset: { version: "1.0" },
  geometricError: 1,
  root: {
    transform: [
      -0.28881271, 0.95738562, 0, 0, -0.71007954, -0.21420836, 0.67074721, 0,
      0.64216373, 0.19372032, 0.74168604, 0, 4103371.51391358, 1237856.30615443,
      4707583.85766857, 1,
    ],
    boundingVolume: {
      box: [
        0,
        0,
        topEdge / 2 - 0.3,
        halfSize,
        0,
        0,
        0,
        spanLength,
        0,
        0,
        0,
        5.3,
      ],
    },
    geometricError: 0,
    refine: "REPLACE",
    content: { url: tileContent },
  },
});

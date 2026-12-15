/** Check packed bytes and picks across formats, strides and alignments. */

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { Document, NodeIO } from "@gltf-transform/core";
import draco3d from "draco3dgltf";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import {
  FIXTURE_CODEC_TILES,
  generateTiles3dFixture,
} from "../../scripts/generateTiles3dFixture.ts";
import type { DecodeTileRequest, TextureCapabilities } from "./decode";
import { decodeTileContent } from "./decode/decoder";
import { installDecodeWorker } from "./decode/workerRuntime";
import type { DecodeTileOptions } from "./decode/gltfTypes";
import type {
  DecodedMeshPrimitive,
  DecodedTexture,
  DecodedTileContent as DecodeResult,
} from "./decode/types";
import type { Bounds } from "../core/geometry";
import {
  terrainCoverageFixture,
  terrainOpacityFixture,
  type JsonFixture,
} from "../../test/fixtures/tilesetJson";
import {
  meshFootprintBounds,
  packMeshPages,
  type MeshTilePages,
} from "./meshPageData";

// Force the portable read path.
const endianness = vi.hoisted(() => ({ little: true }));
vi.mock("../core/byteOrder", () => ({
  get LITTLE_ENDIAN() {
    return endianness.little;
  },
}));

afterEach(() => {
  endianness.little = true;
  vi.restoreAllMocks();
});

let fixtureDir = "";

beforeAll(async () => {
  fixtureDir = await mkdtemp(resolve(tmpdir(), "tiled-vtkjs-pages-"));
  await generateTiles3dFixture(fixtureDir);
}, 30_000);

afterAll(async () => {
  if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
});

const UNIT_MATRIX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

const buildRequest = (
  tileContent: ArrayBuffer,
  fieldName: string,
  textureSupport: TextureCapabilities = {
    capabilityKey: "rgba",
    compressedFormats: [],
  },
): DecodeTileRequest => ({
  content: tileContent,
  contentUrl: `https://fixture.invalid/content/${fieldName}`,
  revision: "pages",
  accumulatedTransform: [...UNIT_MATRIX],
  tilesetToScene: [...UNIT_MATRIX],
  textureCapabilities: textureSupport,
  prepareMeshPages: { id: fieldName, depth: 1 },
});

const copyBuffer = (byteView: Uint8Array): ArrayBuffer =>
  byteView.buffer.slice(
    byteView.byteOffset,
    byteView.byteOffset + byteView.byteLength,
  ) as ArrayBuffer;

const generated = async (fieldName: string) =>
  copyBuffer(await readFile(resolve(fixtureDir, "content", fieldName)));

const checkedIn = async (fieldName: string) =>
  copyBuffer(
    await readFile(
      new URL(
        `../../test/fixtures/tiles3d-decode/${fieldName}`,
        import.meta.url,
      ),
    ),
  );

// Distinct texels make changes visible to the checksum.
const rasterData: DecodeTileOptions["decodeRasterImage"] = async () => {
  const pixelColor = new Uint8Array(40 * 36 * 4);
  for (let i = 0; i < pixelColor.length; i += 1)
    pixelColor[i] = (i * 37 + (i >> 5)) & 255;
  return { rgba: pixelColor, width: 40, height: 36 };
};

const mipLevels = (
  properties: { width: number; height: number; levels: readonly unknown[] },
  encodedData: boolean,
) =>
  properties.levels.map((_level, level) => {
    const width = Math.max(1, properties.width >> level);
    const height = Math.max(1, properties.height >> level);
    const testData = new Uint8Array(
      encodedData
        ? Math.max(1, Math.ceil(width / 4)) *
            Math.max(1, Math.ceil(height / 4)) *
            16
        : width * height * 4,
    );
    for (let i = 0; i < testData.length; i += 1)
      testData[i] = (i * 11 + level) & 255;
    return { width, height, data: testData, compressed: encodedData };
  });

const decodePages = async (
  tileContent: ArrayBuffer,
  fieldName: string,
  config: DecodeTileOptions = {},
  capabilities?: TextureCapabilities,
): Promise<MeshTilePages> => {
  const decodedData = await decodeTileContent(
    buildRequest(tileContent, fieldName, capabilities),
    { decodeRasterImage: rasterData, ...config },
  );
  const meshes = decodedData.primitives.filter(
    (meshPrimitive): meshPrimitive is DecodedMeshPrimitive =>
      meshPrimitive.kind === "mesh",
  );
  expect(meshes.length).toBeGreaterThan(0);
  return packMeshPages(meshes, decodedData.origin, { id: fieldName, depth: 1 });
};

const digest = (pageList: MeshTilePages): string => {
  const hash = createHash("sha256");
  const byteView = (binaryView: ArrayBufferView | undefined) => {
    if (!binaryView) return hash.update("-");
    hash.update(binaryView.constructor.name);
    hash.update(
      new Uint8Array(
        binaryView.buffer,
        binaryView.byteOffset,
        binaryView.byteLength,
      ),
    );
  };
  const texture = (sample: DecodedTexture | undefined) => {
    if (!sample) return hash.update("no texture");
    hash.update(JSON.stringify([sample.kind, sample.width, sample.height]));
    if (sample.kind === "rgba") byteView(sample.rgba);
    else sample.levels.forEach(({ data: testData }) => byteView(testData));
  };
  hash.update(JSON.stringify(pageList.origin));
  for (const meshPrimitive of pageList.primitives) {
    hash.update(
      JSON.stringify([meshPrimitive.origin, meshPrimitive.vertexColors]),
    );
    byteView(meshPrimitive.vertices);
    byteView(meshPrimitive.indices);
    texture(meshPrimitive.material.baseColorTexture);
  }
  for (const pick of pageList.pick.primitives) {
    hash.update(JSON.stringify(pick.origin ?? null));
    byteView(pick.positions);
    byteView(pick.indices);
    byteView(pick.uvs);
    const bitMask = pick.alphaMask;
    if (bitMask) {
      hash.update(
        JSON.stringify([bitMask.kind, bitMask.cutoff, bitMask.factorAlpha]),
      );
      byteView(bitMask.vertexColors);
      if (bitMask.kind === "known" && bitMask.texture) {
        hash.update(
          JSON.stringify([bitMask.texture.width, bitMask.texture.height]),
        );
        byteView(bitMask.texture.alpha);
      }
    }
  }
  return hash.digest("hex");
};

const alphaMaskGlb = async (): Promise<ArrayBuffer> => {
  const doc = new Document();
  const storage = doc.createBuffer("buffer");
  const attribute = (
    fieldName: string,
    type: "VEC2" | "VEC3" | "VEC4" | "SCALAR",
    items:
      | Float32Array<ArrayBuffer>
      | Uint16Array<ArrayBuffer>
      | Uint8Array<ArrayBuffer>,
  ) =>
    doc
      .createAccessor(fieldName)
      .setType(type)
      .setArray(items)
      .setBuffer(storage);
  const vertexPositions = attribute(
    "positions",
    "VEC3",
    new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0, 2, 3, 1.5, 0, 0, 1, 2, 0, 1]),
  );
  const uvs = attribute(
    "uvs",
    "VEC2",
    new Float32Array([0, 0, 1, 0, 0, 1, 1, 1, 0.25, 0.5, 0.75, 0.5]),
  );
  const palette = attribute(
    "colors",
    "VEC4",
    new Float32Array([
      1, 0, 0, 1, 0, 1, 0, 0.5, 0, 0, 1, 0.25, 1, 1, 0, 1, 0, 1, 1, 0.75, 1, 0,
      1, 0.6,
    ]),
  );
  const imageTexture = doc
    .createTexture("base")
    .setMimeType("image/png")
    .setImage(new Uint8Array([137, 80, 78, 71]));
  const masked = doc
    .createMaterial("masked")
    .setAlphaMode("MASK")
    .setAlphaCutoff(0.4)
    .setBaseColorFactor([0.9, 0.8, 0.7, 0.6])
    .setBaseColorTexture(imageTexture);
  const indexed = doc
    .createMaterial("indexed")
    .setBaseColorFactor([0.5, 0.25, 1, 1]);
  const meshData = doc
    .createMesh("mesh")
    .addPrimitive(
      doc
        .createPrimitive()
        .setAttribute("POSITION", vertexPositions)
        .setAttribute("TEXCOORD_0", uvs)
        .setAttribute("COLOR_0", palette)
        .setMaterial(masked),
    )
    .addPrimitive(
      doc
        .createPrimitive()
        .setAttribute("POSITION", vertexPositions)
        .setAttribute("COLOR_0", palette)
        .setIndices(
          attribute("indices", "SCALAR", new Uint8Array([0, 1, 2, 2, 1, 3])),
        )
        .setMaterial(indexed),
    );
  doc.createScene("scene").addChild(doc.createNode("node").setMesh(meshData));
  return copyBuffer(await new NodeIO().writeBinary(doc));
};

/**
 * Shift attributes by bytes and append 16-bit indices. Stride 20 interleaves
 * attributes.
 */
const accessorFixture = (
  translation: number,
  interleaved: boolean,
  truncateView?: number,
): ArrayBuffer => {
  const vertexPositions = [0, 0, 0, 4, 0, 0, 0, 5, 1];
  const textureCoordinates = [0, 0, 1, 0, 0.5, 1];
  const indexData = [0, 1, 2];
  const firstIndex = translation + 60;
  const binaryData = new ArrayBuffer(firstIndex + 8);
  const binaryView = new DataView(binaryData);
  for (let currentVertex = 0; currentVertex < 3; currentVertex += 1)
    for (let dimension = 0; dimension < 3; dimension += 1)
      binaryView.setFloat32(
        translation +
          (interleaved ? currentVertex * 20 : currentVertex * 12) +
          dimension * 4,
        vertexPositions[currentVertex * 3 + dimension]!,
        true,
      );
  for (let currentVertex = 0; currentVertex < 3; currentVertex += 1)
    for (let dimension = 0; dimension < 2; dimension += 1)
      binaryView.setFloat32(
        translation +
          (interleaved ? currentVertex * 20 + 12 : 36 + currentVertex * 8) +
          dimension * 4,
        textureCoordinates[currentVertex * 2 + dimension]!,
        true,
      );
  indexData.forEach((sample, itemIndex) =>
    binaryView.setUint16(firstIndex + itemIndex * 2, sample, true),
  );
  const documentJson = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2 },
        ],
      },
    ],
    buffers: [
      {
        uri: `data:application/octet-stream;base64,${Buffer.from(binaryData).toString("base64")}`,
        byteLength: binaryData.byteLength,
      },
    ],
    bufferViews: interleaved
      ? [
          {
            buffer: 0,
            byteOffset: translation,
            byteLength: 60,
            byteStride: 20,
          },
          { buffer: 0, byteOffset: firstIndex, byteLength: 6 },
        ]
      : [
          { buffer: 0, byteOffset: translation, byteLength: 36 },
          { buffer: 0, byteOffset: translation + 36, byteLength: 24 },
          { buffer: 0, byteOffset: firstIndex, byteLength: 6 },
        ],
    accessors: interleaved
      ? [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          {
            bufferView: 0,
            byteOffset: 12,
            componentType: 5126,
            count: 3,
            type: "VEC2",
          },
          { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        ]
      : [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
          { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
        ],
  };
  if (truncateView !== undefined)
    documentJson.bufferViews[truncateView]!.byteLength -= 1;
  return copyBuffer(new TextEncoder().encode(JSON.stringify(documentJson)));
};

it.each([0, 1, 2])(
  "rejects accessor %i when only the backing buffer is long enough",
  async (index) => {
    await expect(
      decodePages(accessorFixture(0, false, index), "short.gltf"),
    ).rejects.toThrow(`glTF accessor ${index} reads past its buffer view`);
  },
);

const CHECKSUMS: Record<string, string> = {
  gltf: "0ff8beeda0f55a5f445d8dea6d63a8116e80cb41957d77373c3b5c370c8b8efe",
  orientation:
    "ce87b5fd32765b7b69a8d9f144ee02728c82c949588758b6373b66eb9295659a",
  masked: "b8cd2af6d3fa91d6502b532ce421f4cd69041b618f1c7a4424bce495c28c4389",
  draco: "46e2f137db1ce07c9c491d6616153857b6c1c3a4ee5af30a6a05db9966de8f2e",
  meshopt: "38d3ee1b5c20e81667c3af3f2ea3220a69f71aafcae89e661d696289acedf9b4",
  "ktx2 compressed":
    "78b8319b119a0def3f99726932769b8af7d4e7ee139c75b94c09160732e7ea37",
  "ktx2 rgba":
    "37bf08ab1ed850e6720b90727ad619bfd035d0eb4f83edf993132eaed2ff27dd",
};

const examples: Record<string, () => Promise<MeshTilePages>> = {
  gltf: async () =>
    decodePages(await generated("level-0-root.glb"), "level-0-root.glb"),
  orientation: async () =>
    decodePages(
      await checkedIn("orientation-test.glb"),
      "orientation-test.glb",
    ),
  masked: async () => decodePages(await alphaMaskGlb(), "masked.glb"),
  draco: async () =>
    decodePages(
      await generated(`${FIXTURE_CODEC_TILES.draco}.glb`),
      "draco.glb",
      { modules: { draco3d } },
    ),
  meshopt: async () =>
    decodePages(await checkedIn("meshopt-quad.glb"), "meshopt-quad.glb"),
  "ktx2 compressed": async () =>
    decodePages(
      await generated(`${FIXTURE_CODEC_TILES.ktx2}.glb`),
      "ktx2.glb",
      {
        transcodeBasis: async (_data, _format, properties) =>
          mipLevels(properties, true),
      },
      { capabilityKey: "astc-4x4", compressedFormats: ["astc-4x4"] },
    ),
  "ktx2 rgba": async () =>
    decodePages(
      await generated(`${FIXTURE_CODEC_TILES.ktx2}.glb`),
      "ktx2.glb",
      {
        transcodeBasis: async (_data, _format, metadata) =>
          mipLevels(metadata, false),
      },
    ),
};

it.each(Object.keys(examples))(
  "packs %s geometry and picking buffers byte for byte",
  async (fieldName) => {
    expect(digest(await examples[fieldName]!())).toBe(CHECKSUMS[fieldName]);
  },
);

it.each(Object.keys(examples))(
  "writes the same %s layout through DataView",
  async (fieldName) => {
    endianness.little = false;
    const uploads = vi.spyOn(DataView.prototype, "setFloat32");
    expect(digest(await examples[fieldName]!())).toBe(CHECKSUMS[fieldName]);
    expect(uploads).toHaveBeenCalled();
  },
);

it.each([
  ["misaligned", 2, false, true],
  ["interleaved", 0, true, true],
  ["misaligned and interleaved", 1, true, true],
  ["interleaved, through DataView,", 0, true, false],
] as const)(
  "packs %s accessors like aligned input",
  async (_, translation, interleaved, little) => {
    endianness.little = little;
    const aligned = await decodePages(
      accessorFixture(0, false),
      "shifted.gltf",
    );
    const shifted = await decodePages(
      accessorFixture(translation, interleaved),
      "shifted.gltf",
    );
    expect(digest(shifted)).toBe(digest(aligned));
    expect(aligned.pick.primitives[0]!.positions).toHaveLength(9);
  },
);

it("transfers packed mesh and picking buffers without source geometry", async () => {
  const messages = await new Promise<{
    message: { kind: string; result: DecodeResult };
    transfer: Transferable[];
  }>((fulfill) => {
    const context = {
      onmessage: null as ((evt: MessageEvent<unknown>) => void) | null,
      postMessage: (detail: unknown, transfer: Transferable[] = []) =>
        fulfill({
          message: detail as { kind: string; result: DecodeResult },
          transfer,
        }),
    };
    installDecodeWorker(context);
    void checkedIn("meshopt-quad.glb").then((tileContent) =>
      context.onmessage!({
        data: {
          kind: "decode",
          jobId: 1,
          request: buildRequest(tileContent, "meshopt-quad.glb"),
        },
      } as MessageEvent<unknown>),
    );
  });
  expect(messages.message.kind).toBe("complete");
  const { result: observed } = messages.message;
  expect(digest(observed.meshPages!)).toBe(CHECKSUMS.meshopt);
  expect(observed.primitives.filter(({ kind }) => kind === "mesh")).toEqual([]);
  const pageList = observed.meshPages!;
  const retained = new Set<ArrayBufferLike>([
    ...pageList.primitives.flatMap(
      ({ vertices: vertexData, indices: indexData }) => [
        vertexData.buffer,
        indexData.buffer,
      ],
    ),
    ...pageList.pick.primitives.flatMap(
      ({ positions: vertexPositions, indices: indexData, uvs }) =>
        [vertexPositions, indexData, uvs].flatMap((items) =>
          items ? [items.buffer] : [],
        ),
    ),
  ]);
  expect(messages.transfer.length).toBeGreaterThan(0);
  expect(
    messages.transfer.every((storage) => retained.has(storage as ArrayBuffer)),
  ).toBe(true);
});

const fixtureGlb = (
  paths: ReadonlyMap<string, JsonFixture>,
  fieldName: string,
) => {
  const fixturePath = paths.get(fieldName)!;
  if (typeof fixturePath.body === "string")
    throw new Error("Expected a binary fixture");
  return copyBuffer(fixturePath.body);
};

const footprintSamples: Record<string, () => Promise<MeshTilePages>> = {
  ...examples,
  opacity: async () =>
    decodePages(
      fixtureGlb(terrainOpacityFixture(), "opacity.glb"),
      "opacity.glb",
    ),
  coverage: async () =>
    decodePages(fixtureGlb(terrainCoverageFixture(), "below.glb"), "below.glb"),
};

const FOOTPRINT_HASHES: Record<string, string> = {
  gltf: "d3b882480ee28bb444eda8c8b63a9d719ef895b3d1a89ac1777bb08716cf4911",
  orientation:
    "587f3eaef81ac531335b3c3b19db65b3cf45d77fe02c4eb85f9c3af87cf48d76",
  masked: "7a9f1111ac331dc38308ca027f0f010b1cc233210af25c5bf4d0256739eb7d62",
  draco: "9579bd9aaec0834f5007299d621cbf8dfef7add80c344ef17a4ad30eac906f98",
  meshopt: "d7d7be0733d46057822859c2e026318253430e7c045876d99375a2e3e5b4e07f",
  "ktx2 compressed":
    "216d120769a30a8aa892c65fdd986b9dfe239e487f0b998b7a0bb1c9b68354b4",
  "ktx2 rgba":
    "216d120769a30a8aa892c65fdd986b9dfe239e487f0b998b7a0bb1c9b68354b4",
  opacity: "728e19df92579e912d8995281eff58c313f9610f55500f8eed56e2d33ca90e94",
  coverage: "0e960de30f98971f7fa7fd50250d28c04990c1d6e9a2fc3564fcaea715069189",
};

const footprintDigest = (extent: Bounds | undefined) =>
  createHash("sha256")
    .update(
      extent
        ? new Uint8Array(
            Float64Array.from([...extent.min, ...extent.max]).buffer,
          )
        : "none",
    )
    .digest("hex");

const trackTileReads = (mapTile: MeshTilePages) => {
  const readCount = { count: 0 };
  const trackReads = <T extends object>(array: T): T =>
    new Proxy(array, {
      get(target, keyName) {
        if (typeof keyName === "string" && /^\d+$/.test(keyName))
          readCount.count += 1;
        const sample = Reflect.get(target, keyName, target) as unknown;
        return typeof sample === "function" ? sample.bind(target) : sample;
      },
    });
  return {
    reads: readCount,
    tile: {
      ...mapTile,
      primitives: mapTile.primitives.map((meshPrimitive) => ({
        ...meshPrimitive,
        vertices: trackReads(meshPrimitive.vertices),
        indices: trackReads(meshPrimitive.indices),
      })),
      pick: {
        ...mapTile.pick,
        primitives: mapTile.pick.primitives.map((meshPrimitive) => ({
          ...meshPrimitive,
          positions: trackReads(meshPrimitive.positions),
          indices: meshPrimitive.indices && trackReads(meshPrimitive.indices),
        })),
      },
    },
  };
};

it.each(Object.keys(footprintSamples))(
  "reads the %s footprint without rescanning decoded vertices",
  async (fieldName) => {
    const { tile, reads } = trackTileReads(
      await footprintSamples[fieldName]!(),
    );
    expect(footprintDigest(meshFootprintBounds(tile))).toBe(
      FOOTPRINT_HASHES[fieldName],
    );
    expect(reads.count).toBe(0);
  },
);

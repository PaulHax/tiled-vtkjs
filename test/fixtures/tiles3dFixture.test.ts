import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, describe, expect, it } from "vitest";

import {
  FIXTURE_CODEC_TILES,
  FIXTURE_SEED,
  createTiles3dFixtureTileset,
  generateTiles3dFixture,
  type FixtureTile,
  type FixtureTileset,
} from "../../scripts/generateTiles3dFixture.ts";

type ManifestRecord = { path: string; bytes: number; sha256: string };
type MeshPrimitive = {
  material: number;
  extensions: { KHR_draco_mesh_compression?: unknown };
};
type GltfDocument = {
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  meshes: { primitives: MeshPrimitive[] }[];
  materials: {
    pbrMetallicRoughness: { baseColorTexture: { index: number } };
  }[];
  textures: { extensions: { KHR_texture_basisu: { source: number } } }[];
  images: ImageSpec[];
  bufferViews: { byteOffset?: number; byteLength: number }[];
};
type ImageSpec = { mimeType: string; bufferView: number };
type GlbContents = { json: GltfDocument; binary: Buffer };

const execute = promisify(execFile);
const temporaryRoot = resolve(
  tmpdir(),
  `tiled-vtkjs-tiles3d-${process.pid}-${Date.now()}`,
);

afterAll(async () => {
  await rm(temporaryRoot, { recursive: true, force: true });
});

async function fileManifest(
  rootNode: string,
  relative = "",
): Promise<ManifestRecord[]> {
  const directory = resolve(rootNode, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  const indexFile: ManifestRecord[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) {
      indexFile.push(...(await fileManifest(rootNode, path)));
    } else {
      const bytes = await readFile(resolve(rootNode, path));
      indexFile.push({
        path: path.replaceAll("\\", "/"),
        bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  }
  return indexFile;
}

function traverseTiles(
  mapTile: FixtureTile,
  depth = 0,
  parentError = Number.POSITIVE_INFINITY,
): { tile: FixtureTile; depth: number }[] {
  expect(mapTile.refine).toBe("REPLACE");
  expect(mapTile.boundingVolume).toEqual({
    box: expect.arrayContaining([]),
  });
  expect(mapTile.boundingVolume.box).toHaveLength(12);
  expect(mapTile.boundingVolume.box.every(Number.isFinite)).toBe(true);
  expect(mapTile.geometricError).toBeGreaterThanOrEqual(0);
  expect(mapTile.geometricError).toBeLessThan(parentError);
  expect(mapTile.transform).toHaveLength(16);
  expect(mapTile.transform?.every(Number.isFinite)).toBe(true);
  expect(mapTile.content.uri).toMatch(/^content\/[a-z0-9-]+\.glb$/);

  const children = mapTile.children ?? [];
  return [
    { tile: mapTile, depth },
    ...children.flatMap((child) =>
      traverseTiles(child, depth + 1, mapTile.geometricError),
    ),
  ];
}

function parseGlb(byteView: Buffer): GlbContents {
  expect(byteView.subarray(0, 4).toString("ascii")).toBe("glTF");
  expect(byteView.readUInt32LE(4)).toBe(2);
  expect(byteView.readUInt32LE(8)).toBe(byteView.byteLength);

  let offset = 12;
  let documentJson: GltfDocument | undefined;
  let binaryData: Buffer | undefined;
  while (offset < byteView.byteLength) {
    const length = byteView.readUInt32LE(offset);
    const type = byteView.readUInt32LE(offset + 4);
    const data = byteView.subarray(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) documentJson = JSON.parse(data.toString("utf8"));
    if (type === 0x004e4942) binaryData = data;
    offset += 8 + length;
  }
  expect(documentJson).toBeDefined();
  expect(binaryData).toBeDefined();
  if (documentJson === undefined || binaryData === undefined)
    throw new Error("GLB lacks a JSON or binary chunk");
  return { json: documentJson, binary: binaryData };
}

function embeddedImage(parsed: GlbContents, bitmap: ImageSpec) {
  const sceneView = parsed.json.bufferViews[bitmap.bufferView]!;
  const start = sceneView.byteOffset ?? 0;
  return parsed.binary.subarray(start, start + sceneView.byteLength);
}

function expectCompleteKtx2MipChain(byteView: Buffer) {
  expect([...byteView.subarray(0, 12)]).toEqual([
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const width = byteView.readUInt32LE(20);
  const height = byteView.readUInt32LE(24);
  const levelCount = byteView.readUInt32LE(40);
  expect(width).toBe(16);
  expect(height).toBe(16);
  expect(levelCount).toBe(1 + Math.floor(Math.log2(Math.max(width, height))));

  for (let level = 0; level < levelCount; level += 1) {
    const entry = 80 + level * 24;
    const byteOffset = Number(byteView.readBigUInt64LE(entry));
    const byteLength = Number(byteView.readBigUInt64LE(entry + 8));
    expect(byteLength).toBeGreaterThan(0);
    expect(byteOffset + byteLength).toBeLessThanOrEqual(byteView.byteLength);
  }
}

async function expectStrictTilesetSchema(
  tilesetFile: string,
  reportDirectory: string,
) {
  const optionsFile = resolve(reportDirectory, "validator-options.json");
  const reportFile = resolve(reportDirectory, "validator-report.json");
  await writeFile(optionsFile, '{"validateContentData":false}\n', "utf8");

  const validator = fileURLToPath(
    new URL("../../node_modules/.bin/3d-tiles-validator", import.meta.url),
  );
  await execute(
    validator,
    [
      "--tilesetFile",
      tilesetFile,
      "--optionsFile",
      optionsFile,
      "--reportFile",
      reportFile,
    ],
    { cwd: dirname(tilesetFile) },
  );
  const report = JSON.parse(await readFile(reportFile, "utf8"));
  expect(report).toMatchObject({
    numErrors: 0,
    numWarnings: 0,
    numInfos: 0,
  });
  expect(report.issues ?? []).toEqual([]);
}

describe("3D Tiles 1.1 fixtures", () => {
  it("keeps consecutive hierarchy reads independent", () => {
    const first = createTiles3dFixtureTileset();
    first.root.content.uri = "mutated.glb";
    first.root.children?.pop();

    const second = createTiles3dFixtureTileset();
    expect(second.root.content.uri).toBe("content/level-0-root.glb");
    expect(second.root.children).toHaveLength(4);
  });

  it("regenerates identical bytes for every fixture", async () => {
    const first = await generateTiles3dFixture(resolve(temporaryRoot, "first"));
    const second = await generateTiles3dFixture(
      resolve(temporaryRoot, "second"),
    );
    expect(await fileManifest(second)).toEqual(await fileManifest(first));

    const tilesetFile = resolve(first, "tileset.json");
    await expectStrictTilesetSchema(tilesetFile, temporaryRoot);
    const tileTree: FixtureTileset = JSON.parse(
      await readFile(tilesetFile, "utf8"),
    );
    expect(tileTree.asset).toEqual({
      version: "1.1",
      tilesetVersion: `seed-${FIXTURE_SEED.toString(16)}`,
    });
    expect(tileTree.geometricError).toBe(48);

    const walked = traverseTiles(tileTree.root);
    expect(Math.max(...walked.map(({ depth }) => depth))).toBe(2);
    expect(walked.filter(({ depth }) => depth === 0)).toHaveLength(1);
    expect(walked.filter(({ depth }) => depth === 1)).toHaveLength(4);
    expect(walked.filter(({ depth }) => depth === 2)).toHaveLength(8);
    expect(new Set(walked.map(({ tile }) => tile.content.uri)).size).toBe(
      walked.length,
    );

    const rootTranslation = tileTree.root.transform.slice(12, 15);
    expect(Math.hypot(...rootTranslation)).toBeGreaterThan(6_300_000);
    for (const { tile, depth } of walked) {
      if (depth === 0) continue;
      expect(Math.hypot(...tile.transform!.slice(12, 15))).toBeGreaterThan(0);
    }

    let dracoTiles = 0;
    let ktx2Tiles = 0;
    let uncompressedTiles = 0;
    for (const { tile } of walked) {
      const parsed = parseGlb(await readFile(resolve(first, tile.content.uri)));
      const extensions = new Set(parsed.json.extensionsUsed ?? []);
      const meshPrimitives = parsed.json.meshes.flatMap(
        (mesh) => mesh.primitives,
      );
      expect(meshPrimitives).toHaveLength(2);
      for (const primitive of meshPrimitives) {
        const surfaceMaterial = parsed.json.materials[primitive.material]!;
        expect(
          surfaceMaterial.pbrMetallicRoughness.baseColorTexture.index,
        ).toBeTypeOf("number");
      }

      if (extensions.has("KHR_draco_mesh_compression")) {
        dracoTiles += 1;
        expect(tile.content.uri).toBe(
          `content/${FIXTURE_CODEC_TILES.draco}.glb`,
        );
        expect(parsed.json.extensionsRequired).toContain(
          "KHR_draco_mesh_compression",
        );
        for (const primitive of meshPrimitives) {
          expect(primitive.extensions.KHR_draco_mesh_compression).toBeDefined();
        }
      } else if (extensions.has("KHR_texture_basisu")) {
        ktx2Tiles += 1;
        expect(tile.content.uri).toBe(
          `content/${FIXTURE_CODEC_TILES.ktx2}.glb`,
        );
        expect(parsed.json.extensionsRequired).toContain("KHR_texture_basisu");
        const imageTexture = parsed.json.textures[0]!;
        const source = imageTexture.extensions.KHR_texture_basisu.source;
        const bitmap = parsed.json.images[source]!;
        expect(bitmap.mimeType).toBe("image/ktx2");
        expectCompleteKtx2MipChain(embeddedImage(parsed, bitmap));
      } else {
        uncompressedTiles += 1;
      }
    }

    expect(dracoTiles).toBe(1);
    expect(ktx2Tiles).toBe(1);
    expect(uncompressedTiles).toBe(11);
  }, 120_000);
});

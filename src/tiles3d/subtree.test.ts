import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import {
  makeSubtreeFixture,
  SUBTREE_METADATA_SCHEMA,
} from "../../test/fixtures/subtreeFixture";
import {
  parseSubtree,
  subtreeAvailable,
  subtreeMetadataBox,
  loadSubtree,
  MAX_SUBTREE_BYTES,
} from "./subtree";
import { mortonIndex, subtreeTileIndex } from "./implicitCoordinates";
import { parseTileset } from "./tilesetSource";

const producerOptions = {
  scheme: "QUADTREE",
  levels: 2,
  contentCount: 1,
  schema: SUBTREE_METADATA_SCHEMA,
} as const;

const jsonBytes = (document: unknown) =>
  new TextEncoder().encode(JSON.stringify(document)).buffer;

describe("binary subtree metadata", () => {
  it("consumes the checked-in producer wire fixture and tileset-level schema", () => {
    const directory = new URL(
      "../../test/fixtures/tiles3d-implicit/",
      import.meta.url,
    );
    const source = parseTileset(
      JSON.parse(readFileSync(new URL("tileset.json", directory), "utf8")),
      { documentUrl: new URL("tileset.json", directory).href },
    );
    const bytes = readFileSync(new URL("subtrees/0/0/0.subtree", directory));
    const content = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
    const descriptor = source.root.implicitTiling!;
    const parsed = parseSubtree(content, {
      scheme: descriptor.subdivisionScheme,
      levels: descriptor.subtreeLevels,
      contentCount: descriptor.contentTemplates.length,
      schema: descriptor.metadataSchema,
    });

    expect(parsed.tileAvailability.availableCount).toBeGreaterThan(4);
    expect(subtreeMetadataBox(parsed, 0)?.center.every(Number.isFinite)).toBe(
      true,
    );
  });
  it("reads availability and maps compact metadata rows to breadth-first Morton indices", () => {
    const parsed = parseSubtree(
      makeSubtreeFixture({
        tileAvailability: [true, true, false, true, false],
        contentAvailability: [false, false, false, true, false],
        childSubtreeAvailability: Array.from(
          { length: 16 },
          (_value, index) => index === 9,
        ),
      }),
      producerOptions,
    );

    expect(
      [...Array(5).keys()].map((index) =>
        subtreeAvailable(parsed.tileAvailability, index),
      ),
    ).toEqual([true, true, false, true, false]);
    expect(subtreeAvailable(parsed.contentAvailability[0]!, 3)).toBe(true);
    expect(subtreeAvailable(parsed.childSubtreeAvailability, 9)).toBe(true);
    expect(
      Array.from(
        { length: 5 },
        (_, index) => subtreeMetadataBox(parsed, index)?.center[0],
      ),
    ).toEqual([0, 1, undefined, 3, undefined]);
  });

  it("pins quadtree x-low/y-high Morton and level offsets", () => {
    expect(mortonIndex("QUADTREE", { level: 2, x: 1, y: 2 })).toBe(9);
    expect(subtreeTileIndex("QUADTREE", { level: 0, x: 0, y: 0 })).toBe(0);
    expect(subtreeTileIndex("QUADTREE", { level: 1, x: 1, y: 0 })).toBe(2);
    expect(subtreeTileIndex("QUADTREE", { level: 2, x: 1, y: 2 })).toBe(14);
  });

  it("rejects content for unavailable tiles", () => {
    expect(() =>
      parseSubtree(
        makeSubtreeFixture({
          tileAvailability: [true, false, true, true, true],
          contentAvailability: [true, true, false, false, false],
        }),
        producerOptions,
      ),
    ).toThrow(/content is available for an unavailable tile/);
  });

  it("rejects a producer metadata box with a variable array length", () => {
    const schema = structuredClone(SUBTREE_METADATA_SCHEMA);
    const bounds: Partial<typeof schema.classes.tile.properties.bounds> =
      schema.classes.tile.properties.bounds;
    delete bounds.count;
    expect(() =>
      parseSubtree(makeSubtreeFixture(), { ...producerOptions, schema }),
    ).toThrow(/fixed array of 12/);
  });

  it("rejects a property-table row count that differs from availability", () => {
    const bytes = makeSubtreeFixture({
      mutateJson: (json) => {
        json.propertyTables[0].count -= 1;
      },
    });
    expect(() => parseSubtree(bytes, producerOptions)).toThrow(
      /available-tile rows/,
    );
  });

  it("rejects invalid binary framing with a typed validation path", () => {
    const bytes = makeSubtreeFixture();
    new DataView(bytes).setUint32(4, 2, true);
    expect(() => parseSubtree(bytes, producerOptions)).toThrow(
      /subtree\.version/,
    );
  });
});

describe("general subtree availability", () => {
  const options = { scheme: "OCTREE", levels: 2, contentCount: 2 } as const;
  const fixture = {
    buffers: [{ uri: "availability", byteLength: 10 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 2 },
      { buffer: 0, byteOffset: 8, byteLength: 2 },
    ],
    tileAvailability: { bitstream: 0, availableCount: 3 },
    contentAvailability: [{ constant: 0 }, { bitstream: 1, availableCount: 1 }],
    childSubtreeAvailability: { constant: 0 },
  };

  it("loads separate external buffers for octree content streams", async () => {
    const encoded = jsonBytes(fixture);
    const result = await loadSubtree(
      encoded,
      options,
      async (uri, length, path) => {
        expect({ uri, length, path }).toEqual({
          uri: "availability",
          length: 10,
          path: "subtree.buffers[0].uri",
        });
        return Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0, 0, 1).buffer;
      },
    );
    expect(result.byteLength).toBe(encoded.byteLength + 10);
    expect(subtreeAvailable(result.tileAvailability, 8)).toBe(true);
    expect(subtreeAvailable(result.tileAvailability, 4)).toBe(false);
    expect(subtreeAvailable(result.contentAvailability[0]!, 8)).toBe(false);
    expect(subtreeAvailable(result.contentAvailability[1]!, 8)).toBe(true);
  });

  it("keeps large constant availability exact without allocating by tile count", () => {
    const encoded = jsonBytes({
      tileAvailability: { constant: 1 },
      childSubtreeAvailability: { constant: 1 },
    });
    const result = parseSubtree(encoded, {
      scheme: "OCTREE",
      levels: 17,
      contentCount: 0,
    });
    expect(result.byteLength).toBe(encoded.byteLength);
    const address = {
      level: 17,
      x: 2 ** 17 - 1,
      y: 2 ** 17 - 1,
      z: 2 ** 17 - 1,
    };
    expect(mortonIndex("OCTREE", address)).toBe(2 ** 51 - 1);
    expect(subtreeAvailable(result.childSubtreeAvailability, 2 ** 51 - 1)).toBe(
      true,
    );
    expect(subtreeAvailable(result.childSubtreeAvailability, 2 ** 51)).toBe(
      false,
    );
  });

  it("rejects availability bits beyond the declared index range", async () => {
    await expect(
      loadSubtree(
        jsonBytes(fixture),
        options,
        async () => Uint8Array.of(3, 3, 0, 0, 0, 0, 0, 0, 0, 1).buffer,
      ),
    ).rejects.toMatchObject({
      name: "TilesetValidationError",
      path: "subtree.tileAvailability.bitstream",
    });
  });

  it("rejects oversized or malformed external buffer declarations", async () => {
    const reader = async () => {
      throw new Error("unexpected read");
    };
    await expect(
      loadSubtree(
        jsonBytes({
          ...fixture,
          buffers: [{ ...fixture.buffers[0], byteLength: MAX_SUBTREE_BYTES }],
        }),
        options,
        reader,
      ),
    ).rejects.toMatchObject({
      name: "TilesetValidationError",
      path: "subtree.buffers[0].byteLength",
    });
    await expect(
      loadSubtree(jsonBytes(fixture), options, async () => new ArrayBuffer(1)),
    ).rejects.toMatchObject({
      name: "TilesetValidationError",
      path: "subtree.buffers[0].byteLength",
    });
    await expect(
      loadSubtree(
        jsonBytes({
          ...fixture,
          bufferViews: [
            { ...fixture.bufferViews[0], byteLength: 11 },
            fixture.bufferViews[1],
          ],
        }),
        options,
        async () => new ArrayBuffer(10),
      ),
    ).rejects.toMatchObject({
      name: "TilesetValidationError",
      path: "subtree.bufferViews[0]",
    });
  });
});

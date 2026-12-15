/** Hash worker bounds at Float64 precision. */

import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import { gaussianGlb } from "../../test/fixtures/gaussianGlb";
import { gaussianTilesFixture } from "../../test/fixtures/gaussianTiles";
import { terrainFootprintFixture } from "../../test/fixtures/tilesetJson";
import { IDENTITY } from "../core/mat4";
import type { Bounds } from "../core/geometry";
import type { DecodeTileRequest } from "./decode";
import { installDecodeWorker } from "./decode/workerRuntime";
import type { DecodedTileContent } from "./decode/types";
import type { SplatTilePages } from "./splatPageData";
import { createSplatTerrainCoverage } from "./webgpu/splatTerrainCoverage";

const copyBuffer = (byteView: Uint8Array): ArrayBuffer =>
  byteView.buffer.slice(
    byteView.byteOffset,
    byteView.byteOffset + byteView.byteLength,
  ) as ArrayBuffer;

const footprintMesh = () => {
  const fixturePath = terrainFootprintFixture("splat").get("splats.glb")!;
  if (typeof fixturePath.body === "string")
    throw new Error("Expected a binary fixture");
  return copyBuffer(fixturePath.body);
};

/** Generate repeatable pages with some fully transparent splats. */
const multiPageGlb = (count: number) =>
  gaussianGlb({
    degree: 1,
    extension: { kernel: "ellipse" },
    mutate(documentJson, arrays) {
      let snapshot = 0x2545f491;
      const nextRandom = () => {
        snapshot = (Math.imul(snapshot, 1664525) + 1013904223) >>> 0;
        return snapshot / 0x1_0000_0000;
      };
      documentJson.nodes[0]!.translation = [12.5, -3.25, 40];
      documentJson.nodes[0]!.rotation = [0.1, 0.2, 0.3, Math.sqrt(1 - 0.14)];
      documentJson.nodes[0]!.scale = [1.5, 0.75, 2];
      for (const [attributeName, items] of arrays) {
        const dimension = items.length / 3;
        const nextValue = new Float32Array(count * dimension);
        for (let i = 0; i < nextValue.length; i += 1) {
          const sample = nextRandom();
          nextValue[i] = attributeName.endsWith("OPACITY")
            ? i % 97 === 0
              ? 0
              : sample
            : attributeName.endsWith("SCALE")
              ? 0.01 + sample * 0.4
              : attributeName.endsWith("ROTATION")
                ? sample * 2 - 1
                : attributeName === "POSITION"
                  ? (sample - 0.5) * 200
                  : sample - 0.5;
        }
        if (attributeName.endsWith("ROTATION"))
          for (let i = 0; i < nextValue.length; i += 4) {
            const length = Math.hypot(...nextValue.subarray(i, i + 4));
            for (let c = 0; c < 4; c += 1) nextValue[i + c]! /= length;
          }
        arrays.set(attributeName, nextValue);
      }
      let cursor = 0;
      const attributes = [...arrays.values()];
      documentJson.accessors.forEach((attribute, itemIndex) => {
        const array = attributes[itemIndex]!;
        attribute.count = count;
        attribute.componentType = 5126;
        delete attribute.normalized;
        documentJson.bufferViews[itemIndex]!.byteOffset = cursor;
        documentJson.bufferViews[itemIndex]!.byteLength = array.byteLength;
        cursor += array.byteLength;
      });
      documentJson.buffers[0]!.byteLength = cursor;
    },
  });

const pendingRequest = (
  tileContent: ArrayBuffer,
  fieldName: string,
  coverageCutoff: number,
): DecodeTileRequest => ({
  content: tileContent,
  contentUrl: `https://fixture.invalid/${fieldName}`,
  revision: "splat pages",
  accumulatedTransform: [
    ...IDENTITY,
  ] as DecodeTileRequest["accumulatedTransform"],
  tilesetToScene: [...IDENTITY] as DecodeTileRequest["tilesetToScene"],
  textureCapabilities: { capabilityKey: "rgba", compressedFormats: [] },
  gaussianColorSpaces: ["srgb_rec709_display"],
  prepareSplatPages: {
    id: fieldName,
    depth: 1,
    eye: [3, 4, 5],
    coverageCutoff,
  },
});

const decodeInWorker = (sourceData: DecodeTileRequest) =>
  new Promise<DecodedTileContent>((fulfill, fail) => {
    const context = {
      onmessage: null as ((evt: MessageEvent<unknown>) => void) | null,
      postMessage: (detail: unknown) => {
        const reply = detail as {
          kind: string;
          result: DecodedTileContent;
          error?: unknown;
        };
        if (reply.kind === "complete") fulfill(reply.result);
        else fail(new Error(JSON.stringify(reply)));
      },
    };
    installDecodeWorker(context);
    context.onmessage!({
      data: { kind: "decode", jobId: 1, request: sourceData },
    } as MessageEvent<unknown>);
  });

type PageCoverage = {
  readonly pages: readonly {
    readonly index: number;
    readonly bounds: Bounds;
  }[];
  readonly bounds: Bounds;
};

const digest = (coverage: PageCoverage | undefined) => {
  const hash = createHash("sha256");
  if (!coverage) return hash.update("none").digest("hex");
  const values = (extent: Bounds) =>
    new Uint8Array(Float64Array.from([...extent.min, ...extent.max]).buffer);
  for (const { index: itemIndex, bounds: extent } of coverage.pages) {
    hash.update(String(itemIndex));
    hash.update(values(extent));
  }
  hash.update(values(coverage.bounds));
  return hash.digest("hex");
};

const mainThreadCoverage = (mapTile: SplatTilePages, cutoff: number) => {
  const coveredArea = createSplatTerrainCoverage({
    visible: () => [mapTile],
    storage: () => undefined,
    slots: () => undefined,
    alphaCutoff: cutoff,
  });
  const [observed] = coveredArea.getTiles();
  coveredArea.release();
  return (
    observed && {
      bounds: observed.bounds,
      pages: observed.pages.map(({ page: splatPage, bounds: extent }) => ({
        index: mapTile.pages.indexOf(splatPage),
        bounds: extent,
      })),
    }
  );
};

const paths = gaussianTilesFixture().files;
const examples: Record<string, () => ArrayBuffer> = {
  root: () => copyBuffer(paths["root.glb"]),
  left: () => copyBuffer(paths["left.glb"]),
  footprint: footprintMesh,
  quantized: () =>
    gaussianGlb({
      quantized: true,
      degree: 2,
      mutate(documentJson) {
        documentJson.nodes[0]!.translation = [0.125, 2, 3];
        documentJson.nodes[0]!.rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
        documentJson.nodes[0]!.scale = [2, 3, 4];
      },
    }),
  pages: () => multiPageGlb(9000),
};

const CHECKSUMS: Record<string, string> = {
  "root 0.5":
    "b5f0346b5138a078059dc6ccd47ae6cc3ad7ae9f5b2cd156b6d07224e6f6d5cf",
  "root 0.75":
    "140bedbf9c3f6d56a9846d2ba7088798683f4da0c248231336e6a05679e4fdfe",
  "left 0.5":
    "f8a278c1a387ffc9b3593d6acfdbfe300a8816e5361e5a8159af74dc8ad180ae",
  "left 0.75":
    "140bedbf9c3f6d56a9846d2ba7088798683f4da0c248231336e6a05679e4fdfe",
  "footprint 0.5":
    "53869234f277b1dbd533ec5b54ff02a752acb914f66778484179a584a1749a2d",
  "footprint 0.75":
    "d07300fd57a53e914414a6c4ac06758e56cdf561b04ea89324eecb61ea0e871a",
  "quantized 0.5":
    "fb46f5b6d2aa06c65afbb36a10f735f964151c3e1172a0c7192fd54594d665f9",
  "quantized 0.75":
    "df542d687925a2231a7b047e023589a7f6d29253942de95b7575322334d1284a",
  "pages 0.5":
    "463d313a563898a6fe3ef777fc81ac60a54141091932b2fc01f8dd9fbf51f4f6",
  "pages 0.75":
    "9a21668f450f9f3b7ecf1cb7ee7c993fd2d30e9abbfae5d712750ab911773475",
};

const workerCoverage = (mapTile: SplatTilePages): PageCoverage | undefined => {
  const pageList = mapTile.pages.flatMap(({ coverage }, tileIndex) =>
    coverage ? [{ index: tileIndex, bounds: coverage }] : [],
  );
  if (!pageList.length) return;
  const lowerLimit: [number, number, number] = [Infinity, Infinity, Infinity];
  const upperLimit: [number, number, number] = [
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  for (const { bounds: extent } of pageList)
    for (const axis of [0, 1, 2] as const) {
      lowerLimit[axis] = Math.min(lowerLimit[axis], extent.min[axis]);
      upperLimit[axis] = Math.max(upperLimit[axis], extent.max[axis]);
    }
  return { pages: pageList, bounds: { min: lowerLimit, max: upperLimit } };
};

const trackTupleReads = (tile: SplatTilePages) => {
  const readCount = { count: 0 };
  const pageList = tile.pages.map((splatPage) => ({
    ...splatPage,
    tuples: new Proxy(splatPage.tuples, {
      get(target, keyName) {
        if (typeof keyName === "string" && /^\d+$/.test(keyName))
          readCount.count += 1;
        const sample = Reflect.get(target, keyName, target) as unknown;
        return typeof sample === "function" ? sample.bind(target) : sample;
      },
    }),
  }));
  return { tile: { ...tile, pages: pageList }, reads: readCount };
};

const cutoffCases = Object.keys(examples).flatMap((name) =>
  [0.5, 0.75].map((threshold) => [name, threshold] as const),
);

it.each(cutoffCases)(
  "packs %s page bounds at opacity threshold %s",
  async (fieldName, cutoff) => {
    const observed = await decodeInWorker(
      pendingRequest(examples[fieldName]!(), fieldName, cutoff),
    );
    const mapTile = observed.splatPages!;
    expect(mapTile.coverageCutoff).toBe(cutoff);
    expect(digest(workerCoverage(mapTile))).toBe(
      CHECKSUMS[`${fieldName} ${cutoff}`],
    );
  },
);

it.each(cutoffCases)(
  "merges %s page bounds at threshold %s without tuple reads",
  async (fieldName, cutoff) => {
    const observed = await decodeInWorker(
      pendingRequest(examples[fieldName]!(), fieldName, cutoff),
    );
    const { tile, reads } = trackTupleReads(observed.splatPages!);
    expect(digest(mainThreadCoverage(tile, cutoff))).toBe(
      CHECKSUMS[`${fieldName} ${cutoff}`],
    );
    expect(reads.count).toBe(0);
  },
);

it("rejects terrain masks prepared for another opacity cutoff", async () => {
  const observed = await decodeInWorker(
    pendingRequest(examples.left!(), "left", 0.5),
  );
  expect(() => mainThreadCoverage(observed.splatPages!, 0.75)).toThrow(
    RangeError,
  );
});

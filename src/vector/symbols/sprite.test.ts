import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import {
  SpriteFormatError,
  loadSprite,
  parseSpriteIndex,
  premultiplyRgba,
  spriteUrls,
  type SpriteSheet,
} from "./sprite";

const samples = resolve(
  import.meta.dirname,
  "../../../test/fixtures/vector/sprite",
);
const documentJson = (fieldName: string): unknown =>
  JSON.parse(readFileSync(resolve(samples, fieldName), "utf8"));

const readWithSharp = async (blob: Blob): Promise<SpriteSheet> => {
  const { data: testData, info } = await sharp(
    Buffer.from(await blob.arrayBuffer()),
  )
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    pixels: premultiplyRgba(new Uint8Array(testData)),
  };
};

const startServer = (requests: string[]) => async (url: string) => {
  requests.push(url);
  const fieldName = new URL(url).pathname.split("/").at(-1)!;
  try {
    return new Response(readFileSync(resolve(samples, fieldName)));
  } catch {
    return new Response(null, { status: 404 });
  }
};

describe("parseSpriteIndex", () => {
  it("reads every icon in the sheet", () => {
    const itemIndex = parseSpriteIndex(documentJson("sprite.json"));
    expect([...itemIndex.keys()]).toEqual([
      "circle_11",
      "airport_11",
      "road_2",
    ]);
    expect(itemIndex.get("road_2")).toEqual({
      id: "road_2",
      x: 0,
      y: 11,
      width: 22,
      height: 14,
      pixelRatio: 1,
      sdf: false,
    });
    expect(
      parseSpriteIndex(documentJson("sprite@2x.json")).get("circle_11"),
    ).toEqual({
      id: "circle_11",
      x: 0,
      y: 0,
      width: 22,
      height: 22,
      pixelRatio: 2,
      sdf: false,
    });
  });

  it("flags malformed sprite entries", () => {
    expect(() => parseSpriteIndex([])).toThrow(SpriteFormatError);
    expect(() => parseSpriteIndex({ a: { x: 0, y: 0, width: 1 } })).toThrow(
      "needs integer coordinates and dimensions of zero or more",
    );
    expect(() =>
      parseSpriteIndex({
        a: { x: 0, y: 0, width: 1, height: 1, pixelRatio: 0 },
      }),
    ).toThrow("needs a positive pixelRatio");
  });
});

describe("spriteUrls", () => {
  it("keeps query parameters on @2x URLs", () => {
    expect(spriteUrls("https://tiles.example/sprites/ofm?key=1", 2)).toEqual({
      index: "https://tiles.example/sprites/ofm@2x.json?key=1",
      image: "https://tiles.example/sprites/ofm@2x.png?key=1",
    });
    expect(spriteUrls("https://tiles.example/sprites/ofm", 1).image).toBe(
      "https://tiles.example/sprites/ofm.png",
    );
  });
});

describe("loadSprite", () => {
  it("pairs index entries with premultiplied image data", async () => {
    const tileRequests: string[] = [];
    const spriteImage = await loadSprite({
      url: "https://tiles.example/sprite/sprite",
      pixelRatio: 1.5,
      fetch: startServer(tileRequests),
      decode: readWithSharp,
    });
    expect(tileRequests.sort()).toEqual([
      "https://tiles.example/sprite/sprite@2x.json",
      "https://tiles.example/sprite/sprite@2x.png",
    ]);
    expect(spriteImage.pixelRatio).toBe(2);
    expect([spriteImage.sheet.width, spriteImage.sheet.height]).toEqual([
      48, 52,
    ]);
    const road = spriteImage.index.get("road_2")!;
    const mid =
      ((road.y + road.height / 2) * spriteImage.sheet.width +
        road.x +
        road.width / 2) *
      4;
    expect([...spriteImage.sheet.pixels.subarray(mid, mid + 4)]).toEqual([
      200, 200, 200, 200,
    ]);
  });

  it("rejects rectangles outside the sheet", async () => {
    await expect(
      loadSprite({
        url: "https://tiles.example/sprite/sprite",
        pixelRatio: 1,
        fetch: startServer([]),
        decode: async () => ({
          width: 8,
          height: 8,
          pixels: new Uint8Array(256),
        }),
      }),
    ).rejects.toThrow("falls outside the 8 by 8 sheet");
  });

  it("reports HTTP failures", async () => {
    await expect(
      loadSprite({
        url: "https://tiles.example/sprite/missing",
        pixelRatio: 1,
        fetch: startServer([]),
        decode: readWithSharp,
      }),
    ).rejects.toThrow("status 404");
  });
});

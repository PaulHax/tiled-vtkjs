import { orderTileForProgressiveDrawing } from "../../core/pointProgressiveOrder";
import { tileBytes } from "../../core/pointTileData";
import { multiplyMat4 } from "../rtc";
import { decodePnts } from "./pnts";
import { pntsDracoDecoder } from "./pntsDraco";
import { binaryTileType } from "../inspectionContent";
import { TilesetUnsupportedError } from "../tilesetSource";
import { decodeTileContent, type DecodeTileOptions } from "./decoder";
import type { StagedTileGeometry } from "./stagedTilesetContent";
import {
  compositeLeaves,
  readBatchedTile,
  type TileByteSpan,
} from "./tileContainers";
import type { DecodeTileRequest, DecodedTileContent } from "./types";

const decodeBatched = async (
  request: DecodeTileRequest,
  tile: TileByteSpan,
  options: DecodeTileOptions,
): Promise<DecodedTileContent> => {
  const { glb, rtcCenter } = readBatchedTile(tile);
  await options.reserveMemory?.(glb.bytes.byteLength);
  return decodeTileContent(
    {
      ...request,
      content: glb.bytes.slice().buffer,
      ...(request.stageTilesetContent
        ? {
            stageTilesetContent: {
              ...request.stageTilesetContent,
              path: glb.path,
            },
          }
        : {}),
    },
    { ...options, featureRtcCenter: rtcCenter },
  );
};

const decodePointTile = async (
  request: DecodeTileRequest,
  tile: TileByteSpan,
  options: DecodeTileOptions,
): Promise<DecodedTileContent> => {
  const data = await decodePnts(
    tile.bytes,
    multiplyMat4(request.tilesetToScene, request.accumulatedTransform),
    tile.path,
    {
      reserveMemory: options.reserveMemory,
      decodeDraco: pntsDracoDecoder(request.wasm?.draco),
    },
  );
  return {
    primitives: [
      { kind: "points", ...orderTileForProgressiveDrawing(data, tile.path) },
    ],
    origin: [0, 0, 0],
    byteEstimate: { geometry: tileBytes(data), textures: 0 },
  };
};

const TIMING_SAMPLE_LIMIT = 64;

const combineComposite = async (
  request: DecodeTileRequest,
  tile: TileByteSpan,
  options: DecodeTileOptions,
): Promise<DecodedTileContent> => {
  const result: DecodedTileContent = {
    primitives: [],
    origin: [0, 0, 0],
    byteEstimate: { geometry: 0, textures: 0 },
  };
  const ignoredExtensions = new Set<string>();
  const diagnostics: NonNullable<DecodedTileContent["diagnostics"]> = {
    totalDecodeMs: 0,
    basisRuntimeInitializationMs: 0,
    basisTranscodeMs: 0,
    basisTranscodeSamplesMs: [],
    basisTextures: 0,
    basisTarget: null,
  };

  for (const leaf of compositeLeaves(tile)) {
    const type = binaryTileType(leaf.bytes);
    if (type !== "b3dm" && type !== "pnts")
      throw new TilesetUnsupportedError(
        "cmpt inner " + (type ?? "unknown content"),
        leaf.path,
      );
    const content = await (type === "pnts"
      ? decodePointTile(request, leaf, options)
      : decodeBatched(request, leaf, options));
    for (const primitive of content.primitives) {
      result.primitives.push(
        primitive.kind === "mesh"
          ? { ...primitive, origin: primitive.origin ?? content.origin }
          : primitive,
      );
    }
    result.byteEstimate.geometry += content.byteEstimate.geometry;
    result.byteEstimate.textures += content.byteEstimate.textures;
    for (const extension of content.ignoredExtensions ?? [])
      ignoredExtensions.add(extension);
    const timing = content.diagnostics;
    if (timing) {
      diagnostics.totalDecodeMs += timing.totalDecodeMs;
      diagnostics.basisRuntimeInitializationMs +=
        timing.basisRuntimeInitializationMs;
      diagnostics.basisTranscodeMs += timing.basisTranscodeMs;
      diagnostics.basisTextures += timing.basisTextures;
      diagnostics.basisTarget ??= timing.basisTarget;
      diagnostics.basisTranscodeSamplesMs = diagnostics.basisTranscodeSamplesMs
        .concat(timing.basisTranscodeSamplesMs)
        .slice(-TIMING_SAMPLE_LIMIT);
    }
  }
  if (ignoredExtensions.size)
    result.ignoredExtensions = [...ignoredExtensions].sort();
  result.diagnostics = diagnostics;
  return result;
};

export const decodeStagedGeometry = (
  request: DecodeTileRequest,
  staged: StagedTileGeometry,
  path: string,
  options: DecodeTileOptions,
): Promise<DecodedTileContent> => {
  if (staged.kind === "gltf")
    return decodeTileContent({ ...request, content: staged.content }, options);
  const tile = { bytes: new Uint8Array(staged.content), path };
  if (staged.kind === "pnts") return decodePointTile(request, tile, options);
  return staged.kind === "b3dm"
    ? decodeBatched(request, tile, options)
    : combineComposite(request, tile, options);
};

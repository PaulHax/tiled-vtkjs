import type { CompiledLayer } from "../style/compileStyle";
import {
  clearColor,
  evaluateOutlinePaint,
  evaluatePaint,
  NO_FEATURE,
  type PaintValues,
} from "../style/evaluatePaint";

export const PAINT_BLOCK_BYTES = 64;

/** One block per draw for this zoom and density. */
export type PaintTable = Readonly<{
  bindGroup: GPUBindGroup;
  fill: Int32Array;
  outline: Int32Array;
  clear: GPUColorDict;
  /** Subsequent backgrounds cover the tile with quads. */
  backgrounds: readonly number[];
}>;

/** Running ends of dash and gap intervals in stroke widths. */
const dashStops = (
  dash: readonly number[],
): { start: boolean; edges: number[] } => {
  const pieces: { from: number; dash: boolean }[] = [];
  let patternOffset = 0;
  for (const [itemIndex, length] of dash.entries()) {
    const isDash = itemIndex % 2 === 0;
    if (length > 0 && pieces.at(-1)?.dash !== isDash)
      pieces.push({ from: patternOffset, dash: isDash });
    patternOffset += length;
  }
  const start = pieces[0]?.dash ?? true;
  const edges = pieces.slice(1).map((piece) => piece.from);
  if (pieces.length > 0 && pieces.at(-1)!.dash !== start) edges.unshift(0);
  return { start, edges };
};

const writePaintBlock = (
  destination: ArrayBuffer,
  byteOffset: number,
  { width, dashUnit, translate, roundDash, values: items }: Block,
) => {
  const { color, dash, dashTotal } = items;
  const floatView = new Float32Array(
    destination,
    byteOffset,
    PAINT_BLOCK_BYTES / 4,
  );
  const wordList = new Uint32Array(
    destination,
    byteOffset,
    PAINT_BLOCK_BYTES / 4,
  );
  floatView.set(color, 0);
  floatView[4] = width;
  floatView[5] = dashUnit;
  if (dashTotal > 0) {
    const { start: begin, edges } = dashStops(dash);
    wordList[6] = begin ? 1 : 0;
    wordList[7] = roundDash ? 1 : 0;
    floatView.set(edges, 8);
    wordList[12] = edges.length;
    floatView[13] = dashTotal;
  }
  floatView.set(translate, 14);
};

const lineWidthAt = (mapLayer: CompiledLayer, zoomLevel: number): number =>
  Math.max(
    0,
    Number(
      mapLayer.paint["line-width"]!.evaluate({ zoom: zoomLevel }, NO_FEATURE),
    ) || 0,
  );

const texturePixels = (
  [localX, localY]: readonly [number, number],
  deviceScale: number,
): [number, number] => [localX * deviceScale, localY * deviceScale];

type Block = Readonly<{
  layer: number;
  outline: boolean;
  width: number;
  dashUnit: number;
  translate: readonly [number, number];
  roundDash: boolean;
  values: PaintValues;
}>;

/** Reuse tables for matching style zoom and density. */
export const createPaintTables = (
  gpuDevice: GPUDevice,
  mapLayers: readonly CompiledLayer[],
  layoutSpec: GPUBindGroupLayout,
) => {
  const elementStride = Math.max(
    PAINT_BLOCK_BYTES,
    gpuDevice.limits.minUniformBufferOffsetAlignment,
  );
  const lookupTables = new Map<string, PaintTable>();
  const bufferList: GPUBuffer[] = [];
  let byteView = 0;

  const build = (zoomLevel: number, deviceScale: number): PaintTable => {
    const tileBlocks: Block[] = [];
    const backgroundLayers: number[] = [];
    for (const [layerIndex, mapLayer] of mapLayers.entries()) {
      if (mapLayer.type === "symbol") continue;
      if (mapLayer.type === "background" && layerIndex === 0) continue;
      const items = evaluatePaint(mapLayer, zoomLevel);
      if (items) {
        const pathLine = mapLayer.type === "line";
        tileBlocks.push({
          layer: layerIndex,
          outline: false,
          width: pathLine ? items.width * deviceScale : 0,
          // Use the stroke width at the floored zoom for dash spacing.
          dashUnit: pathLine
            ? lineWidthAt(mapLayer, Math.floor(zoomLevel)) *
              2 ** (zoomLevel - Math.floor(zoomLevel)) *
              deviceScale
            : 0,
          translate: texturePixels(items.translate, deviceScale),
          // Resolve layout at the source tile level.
          roundDash:
            pathLine &&
            mapLayer.layout["line-cap"]!.evaluate(
              { zoom: Math.floor(zoomLevel) },
              NO_FEATURE,
            ) === "round",
          values: items,
        });
        if (mapLayer.type === "background") backgroundLayers.push(layerIndex);
      }
      const outline = evaluateOutlinePaint(mapLayer, zoomLevel);
      // Outlines occupy one CSS pixel at every density.
      if (outline)
        tileBlocks.push({
          layer: layerIndex,
          outline: true,
          width: 1,
          dashUnit: 1,
          translate: texturePixels(outline.translate, deviceScale),
          roundDash: false,
          values: outline,
        });
    }
    const payload = new ArrayBuffer(
      Math.max(1, tileBlocks.length) * elementStride,
    );
    const fill = new Int32Array(mapLayers.length).fill(-1);
    const outline = new Int32Array(mapLayers.length).fill(-1);
    for (const [slotIndex, block] of tileBlocks.entries()) {
      const cursor = slotIndex * elementStride;
      (block.outline ? outline : fill)[block.layer] = cursor;
      writePaintBlock(payload, cursor, block);
    }
    const storage = gpuDevice.createBuffer({
      label: "vector tile paint",
      size: payload.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    gpuDevice.queue.writeBuffer(storage, 0, payload);
    bufferList.push(storage);
    byteView += payload.byteLength;
    const [r, g, b, a] = clearColor({ layers: mapLayers }, zoomLevel);
    return {
      bindGroup: gpuDevice.createBindGroup({
        layout: layoutSpec,
        entries: [
          {
            binding: 0,
            resource: { buffer: storage, size: PAINT_BLOCK_BYTES },
          },
        ],
      }),
      fill,
      outline,
      clear: { r, g, b, a },
      backgrounds: backgroundLayers,
    };
  };

  return {
    at(zoomLevel: number, deviceScale: number): PaintTable {
      const lookupKey = zoomLevel + ":" + deviceScale;
      let table = lookupTables.get(lookupKey);
      if (!table) {
        table = build(zoomLevel, deviceScale);
        lookupTables.set(lookupKey, table);
      }
      return table;
    },
    bytes: () => byteView,
    dispose() {
      for (const storage of bufferList) storage.destroy();
      bufferList.length = 0;
      lookupTables.clear();
      byteView = 0;
    },
  };
};

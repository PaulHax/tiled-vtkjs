import { Map as MapLibreMap, setWorkerUrl } from "maplibre-gl";
import type { LayerSpecification } from "maplibre-gl";

import type { TileId } from "../../src/core/webMercator";
import type { PaintedImageryTile } from "../../src/surface/imagery";
import type { StyleSpecification } from "../../src/vector/style/compileStyle";
import { loadStyle } from "../../src/vector/style/loadStyle";
import type { VectorTileData } from "../../src/vector/tile/vectorTileData";
import {
  createVectorImagery,
  type VectorImagerySource,
} from "../../src/vector/vectorImagery";

setWorkerUrl("/maplibre/maplibre-gl-worker.mjs");

const SIDE_LENGTH = 512;
const SOURCE_ID = "omt";
const backdrop = (color: string): LayerSpecification => ({
  id: "background",
  type: "background",
  paint: { "background-color": color },
});
const fillStyle = (
  identifier: string,
  sourceLayerName: string,
  paintSpec: Record<string, unknown>,
): LayerSpecification =>
  ({
    id: identifier,
    type: "fill",
    source: SOURCE_ID,
    "source-layer": sourceLayerName,
    paint: paintSpec,
  }) as LayerSpecification;
const pathLine = (
  identifier: string,
  sourceLayerName: string,
  paintSpec: Record<string, unknown>,
  layoutSpec: Record<string, unknown> = {},
): LayerSpecification =>
  ({
    id: identifier,
    type: "line",
    source: SOURCE_ID,
    "source-layer": sourceLayerName,
    paint: paintSpec,
    layout: layoutSpec,
  }) as LayerSpecification;

const paper = backdrop("#f2efe9");
const roads = (layoutSpec: Record<string, unknown>, width: number) => [
  paper,
  pathLine(
    "roads",
    "transportation",
    { "line-color": "#4a4f5a", "line-width": width },
    layoutSpec,
  ),
];

export const CASES: Record<string, LayerSpecification[]> = {
  background: [backdrop("#7fa3c6")],
  "no background": [
    fillStyle("water", "water", {
      "fill-color": "#3060c0",
      "fill-opacity": 0.6,
    }),
  ],
  fill: [
    paper,
    fillStyle("water", "water", { "fill-color": "#a0c8f0" }),
    fillStyle("wood", "landcover", { "fill-color": "#b8d8a4" }),
  ],
  "fill opacity": [
    paper,
    fillStyle("landuse", "landuse", {
      "fill-color": "#c05050",
      "fill-opacity": 0.45,
    }),
    fillStyle("water", "water", {
      "fill-color": "#2050a0",
      "fill-opacity": 0.3,
    }),
  ],
  "fill outline": [
    paper,
    fillStyle("landuse", "landuse", {
      "fill-color": "#e8d8c8",
      "fill-outline-color": "#a04020",
    }),
    fillStyle("building", "building", {
      "fill-color": "#d9d0c9",
      "fill-outline-color": "#605040",
    }),
  ],
  "fill translate": [
    paper,
    fillStyle("landuse", "landuse", {
      "fill-color": "#a04030",
      "fill-translate": [3, -2],
    }),
    fillStyle("building", "building", {
      "fill-color": "#405060",
      "fill-outline-color": "#102030",
      "fill-translate": {
        stops: [
          [14, [0, 0]],
          [16, [-4, -4]],
        ],
      },
    }),
  ],
  "butt miter": roads({ "line-cap": "butt", "line-join": "miter" }, 6),
  "round round": roads({ "line-cap": "round", "line-join": "round" }, 9),
  "square bevel": roads({ "line-cap": "square", "line-join": "bevel" }, 9),
  "thin lines": [
    paper,
    pathLine("boundary", "boundary", {
      "line-color": "#202020",
      "line-width": 0.5,
    }),
    pathLine("roads", "transportation", {
      "line-color": "#303848",
      "line-width": 1.5,
    }),
  ],
  dashes: [
    paper,
    pathLine("boundary", "boundary", {
      "line-color": "#6a5070",
      "line-width": 2,
      "line-dasharray": [3, 3],
    }),
    pathLine("rivers", "waterway", {
      "line-color": "#4070b0",
      "line-width": 3,
      "line-dasharray": [2, 1],
    }),
  ],
  "round dashes": [
    paper,
    pathLine(
      "boundary",
      "boundary",
      { "line-color": "#6a5070", "line-width": 4, "line-dasharray": [1, 2] },
      { "line-cap": "round", "line-join": "round" },
    ),
    pathLine(
      "rivers",
      "waterway",
      { "line-color": "#4070b0", "line-width": 3, "line-dasharray": [2, 1.5] },
      { "line-cap": "round" },
    ),
  ],
  "layer order": [
    paper,
    pathLine(
      "roads",
      "transportation",
      { "line-color": "#d04030", "line-width": 12 },
      { "line-cap": "round", "line-join": "round" },
    ),
    fillStyle("water", "water", {
      "fill-color": "#2060c0",
      "fill-opacity": 0.6,
    }),
    fillStyle("landuse", "landuse", { "fill-color": "#e0c060" }),
    pathLine("roads-inner", "transportation", {
      "line-color": "#ffffff",
      "line-width": 4,
    }),
  ],
};

const styleForCase = (layers: LayerSpecification[]): StyleSpecification => ({
  version: 8,
  sources: {
    [SOURCE_ID]: {
      type: "vector",
      tiles: [location.origin + "/tiles/{z}/{x}/{y}.mvt"],
      minzoom: 0,
      maxzoom: 14,
    },
  },
  layers,
});

const tileMidpoint = ({ z, x, y }: TileId): [number, number] => {
  const tilesPerAxis = 2 ** z;
  const longitude = ((x + 0.5) / tilesPerAxis) * 360 - 180;
  const projectedMap = Math.PI * (1 - (2 * (y + 0.5)) / tilesPerAxis);
  return [longitude, (Math.atan(Math.sinh(projectedMap)) * 180) / Math.PI];
};

/** Top-left origin with premultiplied RGBA. */
const drawReference = async (
  mapLayers: LayerSpecification[],
  mapTile: TileId,
  visibleFrame: number,
): Promise<Uint8Array> => {
  const parentElement = document.createElement("div");
  parentElement.style.cssText = `width:${visibleFrame}px;height:${visibleFrame}px`;
  document.body.append(parentElement);
  const map = new MapLibreMap({
    container: parentElement,
    style: styleForCase(mapLayers) as never,
    center: tileMidpoint(mapTile),
    zoom: mapTile.z + Math.log2(visibleFrame / SIDE_LENGTH),
    interactive: false,
    attributionControl: false,
    fadeDuration: 0,
    pixelRatio: SIDE_LENGTH / visibleFrame,
    canvasContextAttributes: { preserveDrawingBuffer: true, antialias: false },
  });
  await new Promise<void>((fulfill) => map.once("idle", () => fulfill()));
  const renderCanvas = map.getCanvas();
  const webgl = renderCanvas.getContext("webgl2")!;
  const flipped = new Uint8Array(SIDE_LENGTH * SIDE_LENGTH * 4);
  webgl.readPixels(
    0,
    0,
    SIDE_LENGTH,
    SIDE_LENGTH,
    webgl.RGBA,
    webgl.UNSIGNED_BYTE,
    flipped,
  );
  map.remove();
  parentElement.remove();
  const pixelData = new Uint8Array(flipped.length);
  for (let currentRow = 0; currentRow < SIDE_LENGTH; currentRow++)
    pixelData.set(
      flipped.subarray(
        (SIDE_LENGTH - 1 - currentRow) * SIDE_LENGTH * 4,
        (SIDE_LENGTH - currentRow) * SIDE_LENGTH * 4,
      ),
      currentRow * SIDE_LENGTH * 4,
    );
  return pixelData;
};

let gpuDevice: GPUDevice | undefined;
const graphics = async () => {
  if (!gpuDevice) {
    const gpuAdapter = await navigator.gpu.requestAdapter();
    gpuDevice = await gpuAdapter!.requestDevice();
  }
  return gpuDevice;
};

const loadFixture = async (
  fixtureSource: VectorImagerySource,
  mapTile: TileId,
): Promise<VectorTileData> => {
  let stage = fixtureSource.request(
    fixtureSource.dataTile(mapTile, SIDE_LENGTH),
  );
  const abortSignal = new AbortController().signal;
  for (;;) {
    const observed = await stage.run(abortSignal, () => {});
    if ("value" in observed) return observed.value;
    stage = observed.next;
  }
};

const readAtlasSlot = async (
  gpuDevice: GPUDevice,
  paintSpec: (
    commandEncoder: GPUCommandEncoder,
    sceneView: GPUTextureView,
  ) => void,
): Promise<Uint8Array> => {
  const texture = gpuDevice.createTexture({
    size: [SIDE_LENGTH, SIDE_LENGTH],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const storage = gpuDevice.createBuffer({
    size: SIDE_LENGTH * SIDE_LENGTH * 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const commandEncoder = gpuDevice.createCommandEncoder();
  paintSpec(commandEncoder, texture.createView());
  commandEncoder.copyTextureToBuffer(
    { texture },
    { buffer: storage, bytesPerRow: SIDE_LENGTH * 4 },
    [SIDE_LENGTH, SIDE_LENGTH],
  );
  gpuDevice.queue.submit([commandEncoder.finish()]);
  await storage.mapAsync(GPUMapMode.READ);
  const pixelData = new Uint8Array(storage.getMappedRange().slice(0));
  storage.destroy();
  texture.destroy();
  return pixelData;
};

const renderVectorTile = async (
  mapLayers: LayerSpecification[],
  mapTile: TileId,
  visibleFrame: number,
) => {
  const gpuDevice = await graphics();
  const style = await loadStyle(styleForCase(mapLayers));
  const fixtureSource = createVectorImagery(style, { tileSize: SIDE_LENGTH });
  try {
    const testData = await loadFixture(fixtureSource, mapTile);
    const bitmap = fixtureSource.image(mapTile, testData, visibleFrame);
    const painter = fixtureSource.painter(gpuDevice);
    const durations: number[] = [];
    const timed = (
      commandEncoder: GPUCommandEncoder,
      sceneView: GPUTextureView,
    ) => {
      const begin = performance.now();
      painter.paint(commandEncoder, sceneView, bitmap);
      durations.push(performance.now() - begin);
    };
    const pixels = await readAtlasSlot(gpuDevice, timed);
    await readAtlasSlot(gpuDevice, timed);
    const byteView = painter.residentBytes();
    painter.dispose();
    return {
      pixels,
      zoom: (bitmap.painted as { zoom: number }).zoom,
      dataTile: testData.tile,
      firstPaintMs: durations[0]!,
      repeatPaintMs: durations[1]!,
      residentBytes: byteView,
      bucketBytes:
        testData.fillVertices.byteLength +
        testData.fillIndices.byteLength +
        testData.lineVertices.byteLength +
        testData.lineIndices.byteLength,
      draws: testData.fills.length + testData.lines.length,
    };
  } finally {
    fixtureSource.dispose();
  }
};

const encodedImage = (pixelData: Uint8Array): string => {
  const renderCanvas = document.createElement("canvas");
  renderCanvas.width = renderCanvas.height = SIDE_LENGTH;
  const ctx = renderCanvas.getContext("2d")!;
  const bitmap = ctx.createImageData(SIDE_LENGTH, SIDE_LENGTH);
  for (let i = 0; i < pixelData.length; i += 4) {
    const alpha = pixelData[i + 3]!;
    for (let third = 0; third < 3; third++)
      bitmap.data[i + third] = alpha
        ? Math.min(255, Math.round((pixelData[i + third]! * 255) / alpha))
        : 0;
    bitmap.data[i + 3] = alpha;
  }
  ctx.putImageData(bitmap, 0, 0);
  return renderCanvas.toDataURL("image/png");
};

const compare = (first: Uint8Array, second: Uint8Array) => {
  const summary = (
    dimension: number,
    lookup: (index: number, third: number) => [number, number],
  ) => {
    let accumulator = 0;
    let above16ms = 0;
    let above48ms = 0;
    let upperLimit = 0;
    for (let i = 0; i < dimension * dimension; i++) {
      let maxError = 0;
      for (let third = 0; third < 4; third++) {
        const [p, q] = lookup(i, third);
        const d = Math.abs(p - q);
        accumulator += d;
        maxError = Math.max(maxError, d);
      }
      if (maxError > 16) above16ms++;
      if (maxError > 48) above48ms++;
      upperLimit = Math.max(upperLimit, maxError);
    }
    return {
      meanAbs: accumulator / (dimension * dimension * 4),
      over16: above16ms / (dimension * dimension),
      over48: above48ms / (dimension * dimension),
      max: upperLimit,
    };
  };
  const halfSize = SIDE_LENGTH / 2;
  const rect = (p: Uint8Array, i: number, c: number) => {
    const x = (i % halfSize) * 2;
    const y = Math.floor(i / halfSize) * 2;
    let total = 0;
    for (const [deltaX, deltaY] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ])
      total += p[((y + deltaY!) * SIDE_LENGTH + x + deltaX!) * 4 + c]!;
    return total / 4;
  };
  const diff = new Uint8Array(first.length);
  for (let index = 0; index < first.length; index += 4) {
    let maxError = 0;
    for (let third = 0; third < 4; third++)
      maxError = Math.max(
        maxError,
        Math.abs(first[index + third]! - second[index + third]!),
      );
    diff[index] =
      diff[index + 1] =
      diff[index + 2] =
        Math.min(255, maxError * 4);
    diff[index + 3] = 255;
  }
  return {
    full: summary(SIDE_LENGTH, (i, c) => [
      first[i * 4 + c]!,
      second[i * 4 + c]!,
    ]),
    downsampled: summary(halfSize, (i, c) => [
      rect(first, i, c),
      rect(second, i, c),
    ]),
    diff,
  };
};

const compareTile = async (
  fieldName: string,
  mapTile: TileId,
  dump: boolean,
  visibleFrame = SIDE_LENGTH,
) => {
  const mapLayers = CASES[fieldName]!;
  const baseline = await drawReference(mapLayers, mapTile, visibleFrame);
  const { pixels, ...metrics } = await renderVectorTile(
    mapLayers,
    mapTile,
    visibleFrame,
  );
  const { full, downsampled, diff } = compare(baseline, pixels);
  return {
    ...metrics,
    full,
    downsampled,
    images: dump
      ? {
          maplibre: encodedImage(baseline),
          painter: encodedImage(pixels),
          diff: encodedImage(diff),
        }
      : undefined,
  };
};

const checkResidency = async () => {
  const gpuDevice = await graphics();
  const style = await loadStyle(styleForCase(CASES["layer order"]!));
  const fixtureSource = createVectorImagery(style, { tileSize: SIDE_LENGTH });
  try {
    const tilePainter = fixtureSource.painter(gpuDevice);
    const empty = { z: 14, x: 0, y: 0 };
    const full = { z: 14, x: 2621, y: 6331 };
    const emptyData = await loadFixture(fixtureSource, empty);
    const fullData = await loadFixture(fixtureSource, full);
    const paintSpec = (bitmap: PaintedImageryTile) =>
      readAtlasSlot(gpuDevice, (encoder, view) =>
        tilePainter.paint(encoder, view, bitmap),
      );
    await paintSpec(fixtureSource.image(empty, emptyData, SIDE_LENGTH));
    const baseValue = tilePainter.residentBytes();
    const fullImage = fixtureSource.image(full, fullData, SIDE_LENGTH);
    const firstItem = await paintSpec(fullImage);
    const loaded = tilePainter.residentBytes();
    tilePainter.release(fullData);
    tilePainter.release(emptyData);
    const disposed = tilePainter.residentBytes();
    const again = await paintSpec(fullImage);
    const repainted = tilePainter.residentBytes();
    tilePainter.release(fullData);
    const stop = tilePainter.residentBytes();
    tilePainter.dispose();
    return {
      base: baseValue,
      loaded,
      released: disposed,
      repainted,
      end: stop,
      repaintIdentical: firstItem.every(
        (sample, itemIndex) => sample === again[itemIndex],
      ),
      emptyTransparentData: emptyData.fills.length + emptyData.lines.length,
    };
  } finally {
    fixtureSource.dispose();
  }
};

Object.assign(window, {
  runCase: compareTile,
  residency: checkResidency,
  caseNames: Object.keys(CASES),
});
document.body.dataset.ready = "true";

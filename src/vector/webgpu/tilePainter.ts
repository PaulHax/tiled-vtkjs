import type { ImageryPainter, PaintedImageryTile } from "../../surface/imagery";
import type { VectorRenderTile } from "../renderTile";
import { VECTOR_TILE_EXTENT } from "../mvt/vectorTile";
import type { CompiledLayer } from "../style/compileStyle";
import type { VectorTileData } from "../tile/vectorTileData";
import { createPaintTables } from "./paintUniforms";
import { TILE_BLOCK_BYTES, tilePipelines } from "./tilePipelines";

const INITIAL_RING_TILES = 16;

type LayerBuckets = {
  readonly fillVertices?: GPUBuffer;
  readonly fillIndices?: GPUBuffer;
  readonly lineVertices?: GPUBuffer;
  readonly lineIndices?: GPUBuffer;
  readonly bytes: number;
  /** Most recent encoder using this allocation. */
  encoder?: GPUCommandEncoder;
};

type LinearRing = Readonly<{
  buffer: GPUBuffer;
  bindGroup: GPUBindGroup;
  tiles: number;
}>;

export type TilePainter = ImageryPainter<VectorTileData>;

export const createTilePainter = (
  gpuDevice: GPUDevice,
  mapLayers: readonly CompiledLayer[],
): TilePainter => {
  const renderPipelines = tilePipelines(gpuDevice);
  const tables = createPaintTables(
    gpuDevice,
    mapLayers,
    renderPipelines.paintLayout,
  );
  const elementStride = Math.max(
    TILE_BLOCK_BYTES,
    gpuDevice.limits.minUniformBufferOffsetAlignment,
  );
  const tileUniforms = new Float32Array(TILE_BLOCK_BYTES / 4);
  const buckets = new Map<VectorTileData, LayerBuckets>();
  let geometryBytes = 0;
  /** Keep referenced buffers alive through submit. */
  let removed: GPUBuffer[] = [];
  let quad: { vertices: GPUBuffer; indices: GPUBuffer } | undefined;
  let contour: LinearRing | undefined;
  let bufferEncoder: GPUCommandEncoder | undefined;
  let usedTiles = 0;

  const createRing = (tileSet: number): LinearRing => {
    const storage = gpuDevice.createBuffer({
      label: "vector tile transforms",
      size: tileSet * elementStride,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    return {
      buffer: storage,
      tiles: tileSet,
      bindGroup: gpuDevice.createBindGroup({
        layout: renderPipelines.tileLayout,
        entries: [
          { binding: 0, resource: { buffer: storage, size: TILE_BLOCK_BYTES } },
        ],
      }),
    };
  };

  /** Every paint needs its own transform until submission releases the block. */
  const tileOffset = (commandEncoder: GPUCommandEncoder): number => {
    if (commandEncoder !== bufferEncoder) {
      bufferEncoder = commandEncoder;
      usedTiles = 0;
      for (const storage of removed) storage.destroy();
      removed = [];
    }
    if (!contour || usedTiles === contour.tiles) {
      if (contour) removed.push(contour.buffer);
      contour = createRing(contour ? contour.tiles * 2 : INITIAL_RING_TILES);
      usedTiles = 0;
    }
    return usedTiles++ * elementStride;
  };

  const uploadBuffer = (
    caption: string,
    currentView: ArrayBufferView<ArrayBuffer> | ArrayBuffer,
    usage: number,
  ): GPUBuffer | undefined => {
    if (currentView.byteLength === 0) return undefined;
    const storage = gpuDevice.createBuffer({
      label: caption,
      size: currentView.byteLength,
      usage: usage | GPUBufferUsage.COPY_DST,
    });
    gpuDevice.queue.writeBuffer(storage, 0, currentView);
    return storage;
  };

  const upload = (payload: VectorTileData): LayerBuckets => {
    let cachedBuckets = buckets.get(payload);
    if (cachedBuckets) return cachedBuckets;
    const { VERTEX, INDEX } = GPUBufferUsage;
    cachedBuckets = {
      fillVertices: uploadBuffer("vector fills", payload.fillVertices, VERTEX),
      fillIndices: uploadBuffer(
        "vector fill indices",
        payload.fillIndices,
        INDEX,
      ),
      lineVertices: uploadBuffer("vector lines", payload.lineVertices, VERTEX),
      lineIndices: uploadBuffer(
        "vector line indices",
        payload.lineIndices,
        INDEX,
      ),
      bytes:
        payload.fillVertices.byteLength +
        payload.fillIndices.byteLength +
        payload.lineVertices.byteLength +
        payload.lineIndices.byteLength,
    };
    buckets.set(payload, cachedBuckets);
    geometryBytes += cachedBuckets.bytes;
    return cachedBuckets;
  };

  const destroyBuckets = (cachedBuckets: LayerBuckets) => {
    for (const storage of [
      cachedBuckets.fillVertices,
      cachedBuckets.fillIndices,
      cachedBuckets.lineVertices,
      cachedBuckets.lineIndices,
    ])
      if (storage) {
        if (cachedBuckets.encoder === bufferEncoder) removed.push(storage);
        else storage.destroy();
      }
  };

  const backgroundQuad = () =>
    (quad ??= {
      vertices: uploadBuffer(
        "vector tile background",
        new Int16Array([
          -32768, -32768, 32767, -32768, -32768, 32767, 32767, 32767,
        ]),
        GPUBufferUsage.VERTEX,
      )!,
      indices: uploadBuffer(
        "vector tile background indices",
        new Uint32Array([0, 1, 2, 2, 1, 3]),
        GPUBufferUsage.INDEX,
      )!,
    });

  return {
    paint(
      commandEncoder: GPUCommandEncoder,
      slotIndex: GPUTextureView,
      bitmap: PaintedImageryTile,
    ) {
      const {
        data: payload,
        zoom: zoomLevel,
        pixelRatio: deviceScale,
      } = bitmap.painted as VectorRenderTile;
      const table = tables.at(zoomLevel, deviceScale);
      const { tile: mapTile } = bitmap;
      const scale = 2 ** (mapTile.z - payload.tile.z);
      tileUniforms[0] = (2 * scale) / VECTOR_TILE_EXTENT;
      tileUniforms[1] = (-2 * scale) / VECTOR_TILE_EXTENT;
      tileUniforms[2] = -2 * (mapTile.x - payload.tile.x * scale) - 1;
      tileUniforms[3] = 2 * (mapTile.y - payload.tile.y * scale) + 1;
      tileUniforms[4] = VECTOR_TILE_EXTENT / (scale * bitmap.size);
      const cursor = tileOffset(commandEncoder);
      gpuDevice.queue.writeBuffer(contour!.buffer, cursor, tileUniforms);
      const graphics = upload(payload);
      graphics.encoder = commandEncoder;

      const pass = commandEncoder.beginRenderPass({
        label: "vector tile",
        colorAttachments: [
          {
            view: slotIndex,
            loadOp: "clear",
            storeOp: "store",
            clearValue: table.clear,
          },
        ],
      });
      pass.setBindGroup(0, contour!.bindGroup, [cursor]);
      const { fills, lines: paths } = payload;
      const { backgrounds: backgroundLayers } = table;
      let category: "fill" | "line" | "background" | undefined;
      let fillStyle = 0;
      let pathLine = 0;
      let backdrop = 0;
      for (;;) {
        const fillLayer = fills[fillStyle]?.layer ?? Infinity;
        const lineLayer = paths[pathLine]?.layer ?? Infinity;
        const backgroundLayer = backgroundLayers[backdrop] ?? Infinity;
        const nextValue = Math.min(fillLayer, lineLayer, backgroundLayer);
        if (nextValue === Infinity) break;
        if (nextValue === backgroundLayer) {
          backdrop += 1;
          if (category !== "background") {
            const { vertices: vertexData, indices: indexData } =
              backgroundQuad();
            pass.setPipeline(renderPipelines.fill);
            pass.setVertexBuffer(0, vertexData);
            pass.setIndexBuffer(indexData, "uint32");
            category = "background";
          }
          pass.setBindGroup(1, table.bindGroup, [table.fill[nextValue]!]);
          pass.drawIndexed(6);
        } else if (nextValue === fillLayer) {
          const interval = fills[fillStyle++]!;
          const block = table.fill[nextValue]!;
          if (block < 0) continue;
          if (category !== "fill") {
            pass.setPipeline(renderPipelines.fill);
            pass.setVertexBuffer(0, graphics.fillVertices!);
            pass.setIndexBuffer(graphics.fillIndices!, "uint32");
            category = "fill";
          }
          pass.setBindGroup(1, table.bindGroup, [block]);
          pass.drawIndexed(interval.indexCount, 1, interval.firstIndex);
        } else {
          const interval = paths[pathLine++]!;
          // Outlines reuse the stroke pipeline.
          const block =
            mapLayers[nextValue]!.type === "fill"
              ? table.outline[nextValue]!
              : table.fill[nextValue]!;
          if (block < 0) continue;
          if (category !== "line") {
            pass.setPipeline(renderPipelines.line);
            pass.setVertexBuffer(0, graphics.lineVertices!);
            pass.setIndexBuffer(graphics.lineIndices!, "uint32");
            category = "line";
          }
          pass.setBindGroup(1, table.bindGroup, [block]);
          pass.drawIndexed(interval.indexCount, 1, interval.firstIndex);
        }
      }
      pass.end();
    },
    release(payload) {
      const cachedBuckets = buckets.get(payload);
      if (!cachedBuckets) return;
      buckets.delete(payload);
      geometryBytes -= cachedBuckets.bytes;
      destroyBuckets(cachedBuckets);
    },
    residentBytes: () =>
      geometryBytes +
      tables.bytes() +
      (contour ? contour.tiles * elementStride : 0) +
      (quad ? 40 : 0),
    dispose() {
      for (const cachedBuckets of buckets.values()) {
        cachedBuckets.encoder = undefined;
        destroyBuckets(cachedBuckets);
      }
      buckets.clear();
      geometryBytes = 0;
      for (const storage of removed) storage.destroy();
      removed = [];
      contour?.buffer.destroy();
      contour = undefined;
      bufferEncoder = undefined;
      quad?.vertices.destroy();
      quad?.indices.destroy();
      quad = undefined;
      tables.dispose();
    },
  };
};

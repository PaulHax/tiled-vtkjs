import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkPointSpriteMapper from "@kitware/vtk.js/Rendering/Core/PointSpriteMapper";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkWebGPUPointPageStorage, {
  packPointTuples,
  TUPLE_BYTES,
} from "@kitware/vtk.js/Rendering/WebGPU/PointPageStorage";

import type { FrameContext, RenderLayer } from "../core/renderLayer";
import type { ResourcePipeline } from "../core/stream/resourcePipeline";
import type { PointTileData } from "../core/pointTileData";
import { cutFadeProgress } from "./cutFade";
import { createPageResidency, pageCapacity } from "./pageResidency";

const POINTS_PER_PAGE = 4096;
const pageBytes = POINTS_PER_PAGE * TUPLE_BYTES;
const pagesNeeded = (points: number) => Math.ceil(points / POINTS_PER_PAGE);

export const pointPageBytes = (points: number) =>
  pagesNeeded(points) * pageBytes;

export const pointPageByteLimit = (gpuDevice: GPUDevice) =>
  pageCapacity(gpuDevice, pageBytes) * pageBytes;

export const pointGpuTupleBytes = TUPLE_BYTES;

export type PointPageTile = {
  readonly id?: string;
  readonly key: string;
  readonly depth: number;
  readonly member: string;
  readonly data: PointTileData;
};

export type PointPageDraw = {
  readonly tile: PointPageTile;
  readonly count: number;
  readonly diameterCssPx: number;
  readonly worldSize: number;
};

type Options = {
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly device: () => vtkWebGPUDevice | undefined;
  readonly resources: ResourcePipeline;
  readonly onReady: (tile: PointPageTile) => void;
  readonly onError?: (error: unknown, tile: PointPageTile) => void;
};

let nextLayer = 0;

export const createPointPageLayer = (options: Options) => {
  const { resources } = options;
  const mapper = vtkPointSpriteMapper.newInstance({
    circle: false,
    scaleFactor: 0,
  });
  const actor = vtkActor.newInstance({
    pickable: false,
    useBounds: false,
    visibility: false,
  });
  actor.setMapper(mapper);
  actor.getProperty().setLighting(false);
  options.renderer.addActor(actor);

  let requestedDraws: readonly PointPageDraw[] = [];
  let visibleDraws: readonly PointPageDraw[] = [];
  let lastPixelRatio = 0;
  const fadeStarts = new Map<PointPageTile, number>();

  const pageList = createPageResidency({
    resources,
    prefix: "points:" + nextLayer++ + ":",
    id: (mapTile: PointPageTile) => mapTile.key,
    member: (mapTile) => mapTile.member,
    onReady: options.onReady,
    onError: (cause, mapTile) => options.onError?.(cause, mapTile),
    kind: "point",
    pageBytes,
    pageCount: (tile) => pagesNeeded(tile.data.pointCount),
    pageOrigin: (mapTile) => [...mapTile.data.origin],
    createStorage(gpuDevice, pageLimit) {
      const store = vtkWebGPUPointPageStorage.newInstance({
        pageTupleCount: POINTS_PER_PAGE,
        pageCount: Math.min(8, pageLimit),
      });
      store.attachDevice(gpuDevice);
      return store;
    },
    writePage(store, { data: payload }, itemIndex, page) {
      const count = Math.min(
        POINTS_PER_PAGE,
        payload.pointCount - itemIndex * POINTS_PER_PAGE,
      );
      const start = itemIndex * POINTS_PER_PAGE * 3;
      const stop = start + count * 3;
      store.writeTuples(
        page,
        0,
        packPointTuples({
          count,
          positions: payload.positions.subarray(start, stop),
          colors: payload.rgb?.subarray(start, stop),
          colorComponents: 3,
        }),
      );
    },
    presented: () => visibleDraws.map(({ tile }) => tile),
    onDeviceChange: () => reset(),
  });

  const reset = () => {
    actor.setVisibility(false);
    mapper.setPreparedPointPages(null);
    pageList.release();
    visibleDraws = [];
    fadeStarts.clear();
  };

  const layer = {
    pass: "opaque",
    setTiles(load: readonly PointPageTile[], draw: readonly PointPageDraw[]) {
      pageList.setTiles(
        load,
        draw.map(({ tile: mapTile }) => mapTile),
      );
      requestedDraws = draw;
    },
    refreshOrigins: pageList.refreshOrigins,
    ready: pageList.ready,
    retain: pageList.retain,
    presented: () => visibleDraws,
    prepare() {
      const device = options.device();
      if (device) pageList.prepare(device);
    },
    commit({ camera, timestamp }: FrameContext) {
      const store = pageList.storage();
      if (!store || !requestedDraws.every(({ tile }) => layer.ready(tile)))
        return;
      if (
        !fadeStarts.size &&
        lastPixelRatio === camera.devicePixelRatio &&
        requestedDraws.length === visibleDraws.length &&
        requestedDraws.every((entry, i) => {
          const prior = visibleDraws[i]!;
          return (
            entry.tile === prior.tile &&
            entry.count === prior.count &&
            entry.diameterCssPx === prior.diameterCssPx &&
            entry.worldSize === prior.worldSize
          );
        })
      )
        return;
      const ranges: number[] = [];
      const attributes: number[] = [];
      lastPixelRatio = camera.devicePixelRatio;
      const next = new Set(requestedDraws.map(({ tile }) => tile));
      for (const tile of fadeStarts.keys())
        if (!next.has(tile)) fadeStarts.delete(tile);
      const previousTiles = new Set(visibleDraws.map(({ tile }) => tile));
      for (const { tile, count, diameterCssPx, worldSize } of requestedDraws) {
        if (
          visibleDraws.length &&
          !previousTiles.has(tile) &&
          !fadeStarts.has(tile)
        )
          fadeStarts.set(tile, timestamp);
        const start = fadeStarts.get(tile);
        const fade =
          start === undefined ? 1 : cutFadeProgress(start, timestamp);
        if (fade === 1) fadeStarts.delete(tile);
        let remaining = Math.min(count, tile.data.pointCount);
        for (const page of pageList.record(tile)!.slots) {
          if (remaining <= 0) break;
          const length = Math.min(POINTS_PER_PAGE, remaining);
          remaining -= length;
          ranges.push(page, 0, length);
          attributes.push(diameterCssPx * lastPixelRatio, worldSize, fade);
        }
      }
      actor.setVisibility(ranges.length > 0);
      mapper.setPreparedPointPages(
        ranges.length
          ? {
              storage: store,
              ranges: Uint32Array.from(ranges),
              rangeAttributes: Float32Array.from(attributes),
            }
          : null,
      );
      visibleDraws = requestedDraws;
      pageList.presentationChanged();
      if (fadeStarts.size) resources.invalidate();
    },
    residentBytes: () => pageList.storage()?.getByteLength() ?? 0,
    residentBytesFor(source: (tile: PointPageTile) => boolean) {
      let bytes = 0;
      for (const [mapTile, { slots }] of pageList.records()) {
        if (source(mapTile)) bytes += slots.length * pageBytes;
      }
      return bytes;
    },
    releaseGraphicsResources: reset,
    dispose() {
      reset();
      options.renderer.removeActor(actor);
      actor.delete();
      mapper.delete();
    },
  } satisfies RenderLayer & {
    setTiles(
      load: readonly PointPageTile[],
      draw: readonly PointPageDraw[],
    ): void;
    refreshOrigins(includes: (tile: PointPageTile) => boolean): void;
    ready(tile: PointPageTile): boolean;
    retain(tile: PointPageTile): void;
    presented(): readonly PointPageDraw[];
    residentBytesFor(source: (tile: PointPageTile) => boolean): number;
  };
  return layer;
};

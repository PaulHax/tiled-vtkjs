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

const pageTuples = 4096;
const pageBytes = pageTuples * TUPLE_BYTES;
const pagesFor = (points: number) => Math.ceil(points / pageTuples);

export const pointPageBytes = (points: number) => pagesFor(points) * pageBytes;

export const pointPageByteLimit = ({ limits }: GPUDevice) =>
  Math.floor(
    Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) /
      pageBytes,
  ) * pageBytes;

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

type Resident = {
  readonly key: string;
  readonly pages: number[];
  readonly counts: number[];
  ready: boolean;
  cancel?: () => void;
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

  const prefix = "points:" + nextLayer++ + ":";
  let next = 0;
  let storage:
    | ReturnType<typeof vtkWebGPUPointPageStorage.newInstance>
    | undefined;
  let maxPages = 0;
  const records = new Map<PointPageTile, Resident>();
  const waiting = new Map<PointPageTile, number>();
  const failed = new WeakSet<PointPageTile>();
  let capacityVersion = 0;
  let demand = new Set<PointPageTile>();
  let requested: readonly PointPageDraw[] = [];
  let presented: readonly PointPageDraw[] = [];
  let pixelRatio = 0;
  const appearance = new Map<PointPageTile, number>();

  const release = (tile: PointPageTile, record: Resident) => {
    record.cancel?.();
    for (const page of record.pages) storage?.releasePage(page);
    if (record.pages.length) {
      capacityVersion += 1;
      resources.invalidate();
    }
    records.delete(tile);
    resources.cache.remove(record.key);
  };
  const reset = () => {
    actor.setVisibility(false);
    mapper.setPreparedPointPages(null);
    for (const [tile, entry] of records) release(tile, entry);
    storage?.delete();
    storage = undefined;
    waiting.clear();
    presented = [];
    appearance.clear();
  };

  const stage = (tile: PointPageTile, device: vtkWebGPUDevice) => {
    const blockedAt = waiting.get(tile);
    if (blockedAt === capacityVersion || failed.has(tile)) return;
    waiting.delete(tile);
    const entry: Resident = {
      key: prefix + tile.key + ":" + next++,
      pages: [],
      counts: [],
      ready: false,
    };
    records.set(tile, entry);
    const { origin, positions, rgb, pointCount } = tile.data;
    const required = pagesFor(pointCount);
    const queue = () => {
      entry.cancel = resources.uploads.enqueue({
        priority: () => 1,
        onError(error) {
          failed.add(tile);
          release(tile, entry);
          options.onError?.(error, tile);
        },
        run() {
          if (!storage) {
            const gpu = device.getHandle();
            if (!gpu) throw new Error("WebGPU point device is unavailable");
            maxPages = pointPageByteLimit(gpu) / pageBytes;
            storage = vtkWebGPUPointPageStorage.newInstance({
              pageTupleCount: pageTuples,
              pageCount: Math.min(8, maxPages),
            });
            storage.attachDevice(device);
          }
          if (!entry.pages.length && required) {
            if (required > maxPages)
              throw new RangeError(
                "Point node exceeds the device page capacity",
              );
            let pagesNeeded = storage.getAllocatedPageCount() + required;
            if (pagesNeeded > maxPages) {
              for (const [candidate, record] of records) {
                if (
                  demand.has(candidate) ||
                  presented.some(({ tile }) => tile === candidate)
                )
                  continue;
                release(candidate, record);
                pagesNeeded -= record.pages.length;
                if (pagesNeeded <= maxPages) break;
              }
            }
            if (pagesNeeded > maxPages) {
              waiting.set(tile, capacityVersion);
              records.delete(tile);
              if (blockedAt === undefined)
                options.onError?.(
                  new RangeError(
                    "Point page capacity " +
                      maxPages +
                      " cannot hold " +
                      pagesNeeded +
                      " pages",
                  ),
                  tile,
                );
              return;
            }
            if (pagesNeeded > storage.getPageCount())
              storage.grow(
                Math.min(
                  maxPages,
                  Math.max(pagesNeeded, storage.getPageCount() * 2),
                ),
              );
            for (let n = 0; n < required; n += 1) {
              const page = storage.allocatePage()!;
              storage.setPageOrigin(page, [...origin]);
              entry.pages.push(page);
            }
            resources.cache.add(
              entry.key,
              pointPageBytes(pointCount),
              tile.depth,
              resources.frame,
              () => release(tile, entry),
              tile.member,
            );
          }
          const index = entry.counts.length;
          const first = index * pageTuples;
          const count = Math.min(pageTuples, pointCount - first);
          if (count > 0) {
            const start = first * 3;
            const end = start + count * 3;
            storage.writeTuples(
              entry.pages[index]!,
              0,
              packPointTuples({
                count,
                positions: positions.subarray(start, end),
                colors: rgb?.subarray(start, end),
                colorComponents: 3,
              }),
            );
            entry.counts.push(count);
          }
          if (entry.counts.length < required) queue();
          else {
            entry.cancel = undefined;
            entry.ready = true;
            options.onReady(tile);
            resources.invalidate();
          }
        },
      });
    };
    queue();
  };

  const layer = {
    pass: "opaque",
    setTiles(load: readonly PointPageTile[], draw: readonly PointPageDraw[]) {
      const keep = new Set([...load, ...draw.map(({ tile }) => tile)]);
      for (const tile of demand) {
        if (keep.has(tile)) continue;
        const entry = records.get(tile);
        if (entry && !entry.ready) release(tile, entry);
        waiting.delete(tile);
      }
      demand = keep;
      requested = draw;
    },
    ready: (tile: PointPageTile) => records.get(tile)?.ready ?? false,
    retain(tile: PointPageTile) {
      const entry = records.get(tile);
      if (entry?.ready) resources.cache.markUsed(entry.key, resources.frame);
    },
    presented: () => presented,
    prepare() {
      const device = options.device();
      if (!device) return;
      if (storage?.getDevice() && storage.getDevice() !== device) reset();
      for (const { tile } of presented) {
        const entry = records.get(tile);
        if (entry) resources.cache.markUsed(entry.key, resources.frame);
      }
      for (const tile of demand) {
        const entry = records.get(tile);
        if (entry) resources.cache.markUsed(entry.key, resources.frame);
        else stage(tile, device);
      }
    },
    commit({ camera, timestamp }: FrameContext) {
      if (!storage || !requested.every(({ tile }) => layer.ready(tile))) return;
      if (
        !appearance.size &&
        pixelRatio === camera.devicePixelRatio &&
        requested.length === presented.length &&
        requested.every((entry, i) => {
          const prior = presented[i]!;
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
      pixelRatio = camera.devicePixelRatio;
      const next = new Set(requested.map(({ tile }) => tile));
      for (const tile of appearance.keys())
        if (!next.has(tile)) appearance.delete(tile);
      const prior = new Map(
        presented.map((entry) => [entry.tile, entry.count]),
      );
      for (const { tile, count, diameterCssPx, worldSize } of requested) {
        if (presented.length && !prior.has(tile) && !appearance.has(tile))
          appearance.set(tile, timestamp);
        const start = appearance.get(tile);
        const fade =
          start === undefined ? 1 : Math.min(1, (timestamp - start) / 250);
        if (fade === 1) appearance.delete(tile);
        const entry = records.get(tile)!;
        let remaining = count;
        for (const [i, page] of entry.pages.entries()) {
          const length = Math.min(entry.counts[i]!, remaining);
          if (!length) break;
          remaining -= length;
          ranges.push(page, 0, length);
          attributes.push(diameterCssPx * pixelRatio, worldSize, fade);
        }
      }
      actor.setVisibility(ranges.length > 0);
      mapper.setPreparedPointPages(
        ranges.length
          ? {
              storage,
              ranges: Uint32Array.from(ranges),
              rangeAttributes: Float32Array.from(attributes),
            }
          : null,
      );
      presented = requested;
      if (appearance.size) resources.invalidate();
    },
    residentBytes: () => storage?.getByteLength() ?? 0,
    residentBytesFor(source: (tile: PointPageTile) => boolean) {
      let bytes = 0;
      for (const [tile, entry] of records) {
        if (source(tile)) bytes += entry.pages.length * pageBytes;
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
    ready(tile: PointPageTile): boolean;
    retain(tile: PointPageTile): void;
    presented(): readonly PointPageDraw[];
    residentBytesFor(source: (tile: PointPageTile) => boolean): number;
  };
  return layer;
};

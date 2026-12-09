import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkPointGaussianMapper, {
  type PreparedPointPages,
} from "@kitware/vtk.js/Rendering/Core/PointGaussianMapper";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkWebGPUGaussianPageStorage, {
  TUPLE_BYTES,
  TUPLE_FLOATS,
} from "@kitware/vtk.js/Rendering/WebGPU/GaussianPageStorage";
import {
  createDepthSorter,
  getDepthSortScratchBytes,
  type GaussianDepthSorter,
} from "@kitware/vtk.js/Rendering/WebGPU/PointGaussianMapper/depthSorter";

import type { FrameContext, RenderLayer } from "../../core/renderLayer";
import type { SceneCamera } from "../../core/sceneCamera";
import type { MemberPickResult } from "../../core/streamedMember";
import { pickGaussian } from "../gaussianPicking";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import { createSplatTerrainCoverage } from "./splatTerrainCoverage";

import {
  SPLAT_PAGE_TUPLES,
  type SplatColorUpdate,
  type SplatTilePages,
} from "../splatPageData";

export type { SplatTilePages } from "../splatPageData";

type Resident = {
  readonly cacheKey: string;
  readonly slots: number[];
  readonly count: number;
  written: number;
  uploaded: boolean;
  cancel?: () => void;
};

export type SplatQuality = {
  /** 16 by default. Use 24 for deep scenes or "exact" for full precision. */
  readonly keyBits: 16 | 24 | "exact";
  /** Defaults to 1/255 for quantized keys and 0 for exact keys. */
  readonly alphaCutoff?: number;
};

type Options = {
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly device: () => vtkWebGPUDevice | undefined;
  readonly resources: ResourcePipeline;
  readonly member?: (tile: SplatTilePages) => string | undefined;
  readonly initialPages?: number;
  readonly maximumSplats?: number | (() => number);
  readonly onStaged?: (tile: SplatTilePages) => void;
  readonly onReady?: (tile: SplatTilePages) => void;
  readonly onError?: (error: unknown) => void;
  readonly quality?: SplatQuality;
  readonly sameSource?: (a: SplatTilePages, b: SplatTilePages) => boolean;
};

type RangeFade = {
  readonly tile: SplatTilePages;
  readonly from: number;
  readonly to: number;
};

type CutFade = {
  readonly ranges: readonly RangeFade[];
  readonly start: number;
};

const FADE_MS = 250;

const progress = (fade: CutFade, timestamp: number) =>
  Math.min(1, Math.max(0, (timestamp - fade.start) / FADE_MS));

const opacityAt = ({ from, to }: RangeFade, amount: number) =>
  from + (to - from) * amount;

const rangeOpacities = (fade: CutFade, amount: number) => {
  const count = fade.ranges.reduce(
    (total, { tile }) => total + tile.pages.length,
    0,
  );
  const alpha = new Float32Array(count);
  let offset = 0;
  for (const range of fade.ranges) {
    const next = offset + range.tile.pages.length;
    alpha.fill(opacityAt(range, amount), offset, next);
    offset = next;
  }
  return alpha;
};

const quantizedRange = (
  tiles: readonly SplatTilePages[],
  eye: SceneCamera["eye"],
  previous?: [number, number],
): [number, number] => {
  let nearest = Infinity;
  let farthest = 0;
  for (const {
    bounds: { min, max },
  } of tiles) {
    let nearSquared = 0;
    let farSquared = 0;
    for (let axis = 0; axis < 3; axis += 1) {
      const fromLow = eye[axis]! - min[axis]!;
      const fromHigh = max[axis]! - eye[axis]!;
      nearSquared += Math.max(-fromLow, -fromHigh, 0) ** 2;
      farSquared += Math.max(Math.abs(fromLow), Math.abs(fromHigh)) ** 2;
    }
    nearest = Math.min(nearest, Math.sqrt(nearSquared));
    farthest = Math.max(farthest, Math.sqrt(farSquared));
  }
  const high = Math.max(farthest, 1e-12);
  const low = Math.max(nearest, high * 1e-7, 1e-12);
  // Leave room for camera motion so a small move can reuse the quantization.
  if (
    previous &&
    low >= previous[0] &&
    high <= previous[1] &&
    previous[1] / previous[0] <= (16 * high) / low
  )
    return previous;
  return [low / 2, high * 2];
};

export const SPLAT_RENDERER_PAGE_BYTES = SPLAT_PAGE_TUPLES * TUPLE_BYTES;

let layerSerial = 0;

export const createSplatPageLayer = (options: Options) => {
  const { resources } = options;
  const precision = options.quality?.keyBits ?? 16;
  const keyBits = precision === "exact" ? undefined : precision;
  const alphaCutoff = options.quality?.alphaCutoff ?? (keyBits ? 1 / 255 : 0);
  const prefix = "splats:" + layerSerial++ + ":";
  let serial = 0;
  const pageBytes = SPLAT_RENDERER_PAGE_BYTES;
  const mapper = vtkPointGaussianMapper.newInstance({
    anisotropic: true,
    emissive: true,
    scaleFactor: 1,
    coordinateShiftAndScaleEnabled: false,
    boundScale: 6,
    // Keep one shader variant as mixed producer tiles enter and leave.
    usePowerOpacity: true,
  });
  mapper.setAlphaCutoff(alphaCutoff);
  const actor = vtkActor.newInstance({
    pickable: false,
    useBounds: false,
    forceTranslucent: true,
    visibility: false,
  });
  actor.setMapper(mapper);
  actor.getProperty().setLighting(false);
  options.renderer.addActor(actor);

  const coverageSources = new Set<
    ReturnType<typeof createSplatTerrainCoverage>
  >();
  const resident = new Map<SplatTilePages, Resident>();
  const waiting = new Map<SplatTilePages, number>();
  const failed = new WeakSet<SplatTilePages>();
  let availableRevision = 0;
  let storage:
    | ReturnType<typeof vtkWebGPUGaussianPageStorage.newInstance>
    | undefined;
  let sorter: GaussianDepthSorter | undefined;
  let preparedPages: PreparedPointPages | undefined;
  let fade: CutFade | undefined;
  let presented: readonly SplatTilePages[] = [];
  let previousSorter: GaussianDepthSorter | undefined;
  let recovery:
    | {
        readonly tiles: readonly SplatTilePages[];
        readonly capacity: number;
        reported: boolean;
      }
    | undefined;
  let wanted: ReadonlySet<SplatTilePages> = new Set();
  let requested: readonly SplatTilePages[] = [];
  let drawn: readonly SplatTilePages[] = [];
  let maxPages = 0;
  let capacityFailure: string | undefined;

  const remove = (tile: SplatTilePages, entry: Resident) => {
    entry.cancel?.();
    for (const slot of entry.slots) storage?.releasePage(slot);
    if (entry.slots.length) {
      availableRevision += 1;
      resources.invalidate();
    }
    resident.delete(tile);
    resources.cache.remove(entry.cacheKey);
  };

  const release = () => {
    for (const coverage of coverageSources) coverage.reset();
    actor.setVisibility(false);
    mapper.setPreparedPointPages(null);
    preparedPages = undefined;
    fade = undefined;
    presented = [];
    for (const [tile, entry] of resident) remove(tile, entry);
    sorter?.release();
    previousSorter?.release();
    storage?.delete();
    previousSorter = undefined;
    recovery = undefined;
    sorter = undefined;
    storage = undefined;
    waiting.clear();
    capacityFailure = undefined;
    drawn = [];
  };

  const fail = (error: unknown) => options.onError?.(error);

  const stage = (tile: SplatTilePages, device: vtkWebGPUDevice) => {
    const blockedAt = waiting.get(tile);
    if (failed.has(tile) || blockedAt === availableRevision) return;
    waiting.delete(tile);
    let count = 0;
    for (const { tuples } of tile.pages) {
      const length = tuples.length / TUPLE_FLOATS;
      if (!Number.isInteger(length) || length < 1 || length > SPLAT_PAGE_TUPLES)
        throw new RangeError("Invalid Gaussian splat page length");
      count += length;
    }
    const entry: Resident = {
      cacheKey: prefix + tile.id + ":" + serial++,
      slots: [],
      count,
      written: 0,
      uploaded: false,
    };
    resident.set(tile, entry);
    options.onStaged?.(tile);
    const queuePage = () => {
      entry.cancel = resources.uploads.enqueue({
        priority: () => (wanted.has(tile) ? 1 : 0),
        onError(error) {
          failed.add(tile);
          remove(tile, entry);
          fail(error);
        },
        run() {
          if (!storage) {
            const handle = device.getHandle();
            if (!handle)
              throw new Error("The WebGPU splat device is unavailable");
            maxPages = Math.floor(
              Math.min(
                handle.limits.maxBufferSize,
                handle.limits.maxStorageBufferBindingSize,
              ) / pageBytes,
            );
            storage = vtkWebGPUGaussianPageStorage.newInstance({
              pageTupleCount: SPLAT_PAGE_TUPLES,
              pageCount: Math.min(
                maxPages,
                Math.max(1, options.initialPages ?? 4),
              ),
            });
            storage.attachDevice(device);
            sorter = createDepthSorter(device, resources.invalidate);
          }
          if (!entry.slots.length && tile.pages.length) {
            if (tile.pages.length > maxPages)
              throw new RangeError(
                "A Gaussian tile exceeds the device page capacity",
              );
            let capacity = storage.getAllocatedPageCount() + tile.pages.length;
            if (capacity > maxPages) {
              for (const [candidate, retained] of resident) {
                if (wanted.has(candidate) || presented.includes(candidate))
                  continue;
                remove(candidate, retained);
                capacity -= retained.slots.length;
                if (capacity <= maxPages) break;
              }
            }
            if (capacity > maxPages) {
              resident.delete(tile);
              waiting.set(tile, availableRevision);
              if (blockedAt === undefined)
                fail(
                  new RangeError(
                    "Splat page capacity " +
                      maxPages +
                      " cannot hold " +
                      capacity +
                      " pages",
                  ),
                );
              return;
            }
            if (capacity > storage.getPageCount())
              storage.grow(
                Math.min(
                  maxPages,
                  Math.max(capacity, storage.getPageCount() * 2),
                ),
              );
            for (const { origin } of tile.pages) {
              const slot = storage.allocatePage()!;
              entry.slots.push(slot);
              storage.setPageOrigin(slot, origin);
            }
            resources.cache.add(
              entry.cacheKey,
              entry.slots.length * pageBytes,
              tile.depth,
              resources.frame,
              () => remove(tile, entry),
              options.member?.(tile),
            );
          }
          if (entry.written < tile.pages.length) {
            storage.writeTuples(
              entry.slots[entry.written]!,
              0,
              tile.pages[entry.written]!.tuples,
            );
            entry.written += 1;
          }
          if (entry.written === tile.pages.length) {
            entry.cancel = undefined;
            entry.uploaded = true;
            options.onReady?.(tile);
            resources.invalidate();
            return;
          }
          queuePage();
        },
      });
    };
    queuePage();
  };

  const related = (a: SplatTilePages, b: SplatTilePages) =>
    (options.sameSource?.(a, b) ?? true) &&
    (a.id.startsWith(b.id + "/") || b.id.startsWith(a.id + "/"));

  const replacementFade = (
    next: readonly SplatTilePages[],
    timestamp: number,
  ): CutFade | undefined => {
    const previous = new Map<SplatTilePages, number>();
    if (fade) {
      const amount = progress(fade, timestamp);
      for (const range of fade.ranges)
        previous.set(range.tile, opacityAt(range, amount));
    } else {
      for (const tile of drawn) previous.set(tile, 1);
    }
    const retained = new Set(next);
    const outgoing = drawn.flatMap((tile) => {
      const opacity = previous.get(tile) ?? 0;
      return opacity > 0 && !retained.has(tile) ? [{ tile, opacity }] : [];
    });
    const ranges = next.map((tile) => ({
      tile,
      from:
        previous.get(tile) ??
        (outgoing.some(({ tile: prior }) => related(tile, prior)) ? 0 : 1),
      to: 1,
    }));
    for (const { tile, opacity } of outgoing) {
      if (next.some((nextTile) => related(tile, nextTile)))
        ranges.push({ tile, from: opacity, to: 0 });
    }
    if (ranges.some(({ from, to }) => from !== to))
      return { ranges, start: timestamp };
  };

  const visibleTiles = () => {
    const opacities = preparedPages?.rangeOpacities;
    if (!opacities) return presented;
    let first = 0;
    return presented.filter((tile) => {
      const alpha = opacities[first]!;
      first += tile.pages.length;
      return alpha > 0;
    });
  };

  const layer = {
    pass: "splat",
    setTiles(load: readonly SplatTilePages[], show: readonly SplatTilePages[]) {
      const next = new Set([...load, ...show]);
      for (const tile of wanted) {
        if (next.has(tile)) continue;
        waiting.delete(tile);
        const entry = resident.get(tile);
        if (entry && !entry.uploaded) remove(tile, entry);
      }
      wanted = next;
      requested = show;
    },
    ready: (tile: SplatTilePages) => resident.get(tile)?.uploaded === true,
    retain(tile: SplatTilePages) {
      const entry = resident.get(tile);
      if (entry?.uploaded)
        resources.cache.markUsed(entry.cacheKey, resources.frame);
    },
    drawnTiles: () => drawn,
    visibleTiles,
    addTerrainCoverageSource(includes: (tile: SplatTilePages) => boolean) {
      const coverage = createSplatTerrainCoverage({
        visible: () => visibleTiles().filter(includes),
        storage: () => storage,
        slots: (tile) => resident.get(tile)?.slots,
        // Leave terrain visible through faint halos and isolated translucent splats.
        alphaCutoff: Math.max(alphaCutoff, 0.5),
      });
      coverageSources.add(coverage);
      return {
        getTiles: coverage.getTiles,
        draw: coverage.draw,
        top: coverage.top,
        release() {
          coverageSources.delete(coverage);
          coverage.release();
        },
      };
    },
    applyColors(tile: SplatTilePages, updates: readonly SplatColorUpdate[]) {
      for (const { page, colors } of updates) {
        resources.uploads.enqueue({
          priority: () => 0.5,
          run() {
            const target = tile.pages[page]!.tuples;
            for (let index = 0; index < colors.length / 4; index += 1) {
              for (let channel = 0; channel < 3; channel += 1)
                target[index * TUPLE_FLOATS + 12 + channel] =
                  colors[index * 4 + channel]!;
            }
            const state = resident.get(tile);
            const slot = state?.slots[page];
            if (slot !== undefined && state?.uploaded)
              storage?.writeTuples(slot, 0, target);
          },
        });
      }
    },
    pick(
      camera: SceneCamera,
      x: number,
      y: number,
      includes?: (tile: SplatTilePages) => boolean,
    ) {
      let nearest: MemberPickResult | null = null;
      for (const tile of visibleTiles()) {
        if (includes && !includes(tile)) continue;
        for (const page of tile.pages) {
          const hit = pickGaussian(
            camera,
            x,
            y,
            page,
            mapper.getLowpassMatrix(),
            mapper.getBoundScale(),
          );
          if (
            hit?.status === "hit" &&
            (nearest?.status !== "hit" || hit.rayDepth < nearest.rayDepth)
          )
            nearest = hit;
        }
      }
      return nearest;
    },
    prepare() {
      const device = options.device();
      if (!device) return;
      if (storage?.getDevice() && storage.getDevice() !== device) release();
      for (const tile of presented) {
        const entry = resident.get(tile);
        if (entry) resources.cache.markUsed(entry.cacheKey, resources.frame);
      }
      for (const tile of wanted) {
        const entry = resident.get(tile);
        if (entry) resources.cache.markUsed(entry.cacheKey, resources.frame);
        else stage(tile, device);
      }
    },
    commit({ camera, timestamp }: FrameContext) {
      if (!storage || !sorter) return;
      const target = requested.every(layer.ready) ? requested : drawn;
      const sameCut =
        target === drawn ||
        (target.length === drawn.length &&
          target.every((tile, i) => tile === drawn[i]));
      const amount = fade ? progress(fade, timestamp) : 1;
      if (
        sameCut &&
        !previousSorter &&
        !sorter.getFailure() &&
        (!fade || amount < 1)
      ) {
        const gpuSort = preparedPages?.gpuSort;
        if (preparedPages && gpuSort) {
          const distanceRange = gpuSort.keyBits
            ? quantizedRange(presented, camera.eye, gpuSort.distanceRange)
            : undefined;
          if (fade || distanceRange !== gpuSort.distanceRange) {
            preparedPages = {
              ...preparedPages,
              gpuSort:
                distanceRange === gpuSort.distanceRange
                  ? gpuSort
                  : { ...gpuSort, distanceRange },
              rangeOpacities: fade ? rangeOpacities(fade, amount) : undefined,
            };
            mapper.setPreparedPointPages(preparedPages);
          }
        }
        if (fade) resources.invalidate();
        return;
      }
      const budget = Math.min(
        (typeof options.maximumSplats === "function"
          ? options.maximumSplats()
          : options.maximumSplats) ?? 2_000_000,
        maxPages * SPLAT_PAGE_TUPLES,
      );
      const targetCount = target.reduce(
        (total, tile) => total + resident.get(tile)!.count,
        0,
      );
      if (targetCount > budget) {
        const message =
          "Splat sort capacity " +
          budget +
          " cannot hold " +
          targetCount +
          " splats";
        if (capacityFailure !== message) {
          capacityFailure = message;
          fail(new RangeError(message));
        }
        return;
      }
      capacityFailure = undefined;

      const nextFade = sameCut
        ? amount < 1
          ? fade
          : undefined
        : replacementFade(target, timestamp);
      const visible = nextFade
        ? nextFade.ranges.map(({ tile }) => tile)
        : target;
      if (targetCount) {
        const buffer = storage.getBuffer()?.getHandle();
        if (!buffer) return;
        const count = visible.reduce(
          (total, tile) => total + resident.get(tile)!.count,
          0,
        );
        const sortCapacity = Math.max(budget, count);
        const failure = sorter.getFailure();
        if (failure) {
          if (
            recovery?.capacity === sortCapacity &&
            recovery.tiles.length === target.length &&
            recovery.tiles.every((tile, index) => tile === target[index])
          ) {
            if (!recovery.reported) {
              recovery.reported = true;
              fail(new Error(failure));
            }
            return;
          }
          const device = sorter.getDevice();
          if (previousSorter) sorter.release();
          else previousSorter = sorter;
          sorter = createDepthSorter(device, resources.invalidate);
          recovery = { tiles: target, capacity: sortCapacity, reported: false };
        }
        const rangeCapacity = Math.min(maxPages, sortCapacity);
        // A fade can retain two cuts. Keep their scratch reusable when the
        // outgoing cut disappears instead of lowering the allowed bytes.
        const scratchCapacity = Math.max(
          count,
          Math.min(2 * budget, maxPages * SPLAT_PAGE_TUPLES),
        );
        const maximumBytes = getDepthSortScratchBytes(
          sorter.getDevice(),
          scratchCapacity,
          Math.min(maxPages, scratchCapacity),
          maxPages,
          keyBits,
        );
        if (
          !sorter.prepare(
            buffer,
            sortCapacity,
            rangeCapacity,
            maxPages,
            maximumBytes,
            keyBits,
          )
        )
          return;
        const ranges: number[] = [];
        for (const tile of visible)
          resident.get(tile)!.slots.forEach((slot, i) => {
            ranges.push(slot, 0, tile.pages[i]!.tuples.length / TUPLE_FLOATS);
          });
        const gpuSort: PreparedPointPages["gpuSort"] = {
          preparedSorter: sorter,
          maxScratchBytes: maximumBytes,
          keyBits,
          distanceRange: keyBits
            ? quantizedRange(
                visible,
                camera.eye,
                preparedPages?.gpuSort?.distanceRange,
              )
            : undefined,
          onFallback: (reason) => fail(new Error(reason)),
        };
        preparedPages = {
          storage,
          ranges: Uint32Array.from(ranges),
          gpuSort,
          rangeOpacities: nextFade
            ? rangeOpacities(nextFade, progress(nextFade, timestamp))
            : undefined,
        };
        mapper.setPreparedPointPages(preparedPages);
      } else {
        preparedPages = undefined;
        mapper.setPreparedPointPages(null);
      }
      previousSorter?.release();
      previousSorter = undefined;
      fade = nextFade;
      presented = visible;
      actor.setVisibility(targetCount > 0);
      drawn = target;
      if (fade) resources.invalidate();
    },
    residentBytes: () =>
      (storage?.getByteLength() ?? 0) + (sorter?.getScratchBytes() ?? 0),
    releaseGraphicsResources: release,
    dispose() {
      release();
      options.renderer.removeActor(actor);
      actor.delete();
      mapper.delete();
    },
  } satisfies RenderLayer & {
    setTiles(
      load: readonly SplatTilePages[],
      show: readonly SplatTilePages[],
    ): void;
    ready(tile: SplatTilePages): boolean;
    retain(tile: SplatTilePages): void;
    drawnTiles(): readonly SplatTilePages[];
    visibleTiles(): readonly SplatTilePages[];
    addTerrainCoverageSource(includes: (tile: SplatTilePages) => boolean): {
      getTiles: ReturnType<typeof createSplatTerrainCoverage>["getTiles"];
      draw: ReturnType<typeof createSplatTerrainCoverage>["draw"];
      top: ReturnType<typeof createSplatTerrainCoverage>["top"];
      release(): void;
    };
    pick(camera: SceneCamera, x: number, y: number): MemberPickResult | null;
    applyColors(
      tile: SplatTilePages,
      updates: readonly SplatColorUpdate[],
    ): void;
  };
  return layer;
};

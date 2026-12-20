import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkPointGaussianMapper, {
  type PreparedPointPages,
} from "@kitware/vtk.js/Rendering/Core/PointGaussianMapper";
import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import vtkWebGPUGaussianPageStorage, {
  HARMONICS_TUPLE_BYTES,
  packGaussianHarmonics,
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
import { fallbackBudgets } from "../../core/deviceBudgets";
import { cutFadeProgress } from "../../webgpu/cutFade";
import { createPageResidency } from "../../webgpu/pageResidency";
import {
  createSplatTerrainCoverage,
  splatCoveragePipeline,
} from "./splatTerrainCoverage";

import {
  harmonicsPerSplat,
  SPLAT_PAGE_TUPLES,
  splatPageCount,
  splatTileCount,
  splatTileHarmonicDegree,
  type HarmonicDegree,
  type SplatColorUpdate,
  type SplatTilePages,
} from "../splatPageData";

export type { SplatTilePages } from "../splatPageData";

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
  readonly start: number;
  readonly from: number;
  readonly to: number;
};

type CutFade = {
  readonly ranges: readonly RangeFade[];
  readonly start: number;
};

const sameTiles = (
  a: readonly SplatTilePages[],
  b: readonly SplatTilePages[],
) => a === b || (a.length === b.length && a.every((tile, i) => tile === b[i]));

const countSplats = (tiles: readonly SplatTilePages[]) =>
  tiles.reduce((total, tile) => total + splatTileCount(tile), 0);

const progress = (fade: CutFade, timestamp: number) =>
  cutFadeProgress(fade.start, timestamp);

const opacityAt = ({ start, from, to }: RangeFade, timestamp: number) =>
  from + (to - from) * cutFadeProgress(start, timestamp);

const rangeOpacities = (fade: CutFade, timestamp: number) => {
  const count = fade.ranges.reduce(
    (total, { tile }) => total + tile.pages.length,
    0,
  );
  const alpha = new Float32Array(count);
  let offset = 0;
  for (const range of fade.ranges) {
    const next = offset + range.tile.pages.length;
    alpha.fill(opacityAt(range, timestamp), offset, next);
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

/** Coefficient bytes in one GPU page. */
export const splatHarmonicsPageBytes = (shDegree: HarmonicDegree) =>
  SPLAT_PAGE_TUPLES * HARMONICS_TUPLE_BYTES[shDegree];

const DEFAULT_FRAME = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** Encode this page at the storage degree. */
const packPageHarmonics = (
  storagePage: SplatTilePages["pages"][number],
  shDegree: 1 | 2 | 3,
) => {
  const count = splatPageCount(storagePage);
  const { harmonics } = storagePage;
  if (!harmonics) return new Int8Array(count * HARMONICS_TUPLE_BYTES[shDegree]);
  const sourceStride = harmonicsPerSplat(harmonics.degree);
  const pageStride = harmonicsPerSplat(shDegree);
  if (sourceStride === pageStride)
    return packGaussianHarmonics({
      count,
      degree: shDegree,
      coefficients: harmonics.coefficients,
    });
  const coefficients = new Int8Array(count * pageStride);
  for (let splat = 0; splat < count; splat += 1)
    coefficients.set(
      harmonics.coefficients.subarray(
        splat * sourceStride,
        splat * sourceStride + Math.min(sourceStride, pageStride),
      ),
      splat * pageStride,
    );
  return packGaussianHarmonics({ count, degree: shDegree, coefficients });
};

let layerSerial = 0;

export const createSplatPageLayer = (options: Options) => {
  const { resources } = options;
  const precision = options.quality?.keyBits ?? 16;
  const keyBits = precision === "exact" ? undefined : precision;
  const alphaCutoff = options.quality?.alphaCutoff ?? (keyBits ? 1 / 255 : 0);
  // Faint splats should leave terrain visible.
  const coverageCutoff = Math.max(alphaCutoff, 0.5);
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
  let requested: readonly SplatTilePages[] = [];
  let drawn: readonly SplatTilePages[] = [];
  let capacityFailure: string | undefined;
  let shOrder: HarmonicDegree = 0;

  const fail = (cause: unknown) => options.onError?.(cause);

  const makeResidency = () =>
    createPageResidency({
      resources,
      prefix: "splats:" + layerSerial++ + ":",
      id: (mapTile: SplatTilePages) => mapTile.id,
      member: (mapTile) => options.member?.(mapTile),
      onStaged: options.onStaged,
      onReady: (mapTile) => options.onReady?.(mapTile),
      onError: fail,
      kind: "splat",
      pageBytes: SPLAT_RENDERER_PAGE_BYTES,
      chargedPageBytes: () =>
        SPLAT_RENDERER_PAGE_BYTES + splatHarmonicsPageBytes(shOrder),
      pageCount(mapTile) {
        for (const page of mapTile.pages) {
          const spanLength = splatPageCount(page);
          if (
            !Number.isInteger(spanLength) ||
            spanLength < 1 ||
            spanLength > SPLAT_PAGE_TUPLES
          )
            throw new RangeError(
              `Splat page must contain between 1 and ${SPLAT_PAGE_TUPLES} tuples`,
            );
        }
        return mapTile.pages.length;
      },
      pageOrigin: (mapTile, tileIndex) => mapTile.pages[tileIndex]!.origin,
      createStorage(gpuDevice, pageLimit) {
        const store = vtkWebGPUGaussianPageStorage.newInstance({
          pageTupleCount: SPLAT_PAGE_TUPLES,
          pageCount: Math.min(
            pageLimit,
            Math.max(1, options.initialPages ?? 4),
          ),
          harmonicDegree: shOrder,
        });
        store.attachDevice(gpuDevice);
        sorter = createDepthSorter(gpuDevice, resources.invalidate);
        return store;
      },
      writePage(store, mapTile, tileIndex, page) {
        const tilePage = mapTile.pages[tileIndex]!;
        store.writeTuples(page, 0, tilePage.tuples);
        const degree = store.getHarmonicDegree();
        if (!degree) return;
        store.writeHarmonics(page, 0, packPageHarmonics(tilePage, degree));
        store.setPageHarmonicsFrame(
          page,
          tilePage.harmonics?.frame ?? DEFAULT_FRAME,
        );
      },
      presented: () => presented,
      onDeviceChange: () => release(),
    });

  type Residency = ReturnType<typeof makeResidency>;
  let pageList: Residency = makeResidency();
  // Continue drawing from this storage while upgrading bands.
  let retiredPages:
    | {
        readonly pages: Residency;
        readonly sorters: readonly (GaussianDepthSorter | undefined)[];
      }
    | undefined;
  const visibleResidency = () => retiredPages?.pages ?? pageList;

  const releaseOldPages = () => {
    if (!retiredPages) return;
    for (const removed of retiredPages.sorters) removed?.release();
    retiredPages.pages.release();
    retiredPages = undefined;
    for (const coveredArea of coverageSources) coveredArea.reset();
  };

  /** Abandon pending uploads without disturbing visible pages. */
  const releasePendingPages = () => {
    sorter?.release();
    previousSorter?.release();
    pageList.release();
    previousSorter = undefined;
    recovery = undefined;
    sorter = undefined;
    capacityFailure = undefined;
  };

  const release = () => {
    releaseOldPages();
    for (const coverage of coverageSources) coverage.reset();
    actor.setVisibility(false);
    mapper.setPreparedPointPages(null);
    preparedPages = undefined;
    fade = undefined;
    presented = [];
    releasePendingPages();
    drawn = [];
  };

  // A higher degree changes page layout. Draw from the previous layout until
  // all replacements are ready.
  const setHarmonicDegree = (shDegree: HarmonicDegree) => {
    shOrder = shDegree;
    if (pageList.storage()) {
      if (retiredPages || !preparedPages) releasePendingPages();
      else {
        retiredPages = { pages: pageList, sorters: [sorter, previousSorter] };
        pageList = makeResidency();
        sorter = undefined;
        previousSorter = undefined;
        recovery = undefined;
        capacityFailure = undefined;
      }
    }
    resources.invalidate();
  };

  const related = (a: SplatTilePages, b: SplatTilePages) =>
    (options.sameSource?.(a, b) ?? true) &&
    (a.id.startsWith(b.id + "/") || b.id.startsWith(a.id + "/"));

  // A tile arriving elsewhere must not restart a replacement in progress.
  const replacementFade = (
    next: readonly SplatTilePages[],
    timestamp: number,
  ): CutFade | undefined => {
    const previous = new Map<SplatTilePages, RangeFade>();
    if (fade) {
      for (const range of fade.ranges) previous.set(range.tile, range);
    } else {
      for (const tile of drawn)
        previous.set(tile, { tile, from: 1, to: 1, start: timestamp });
    }
    const retained = new Set(next);
    // On reversal, restart the affected ancestors and descendants together
    // from their current weights to avoid discontinuities.
    const reversed = fade?.ranges.filter(
      (range) =>
        range.from !== range.to &&
        retained.has(range.tile) !== (range.to === 1) &&
        cutFadeProgress(range.start, timestamp) < 1,
    );
    const reversing = (tile: SplatTilePages) =>
      reversed?.some((range) => related(tile, range.tile));
    const cutoff = Math.fround(alphaCutoff);
    const outgoing: RangeFade[] = [];
    for (const prior of previous.values()) {
      if (retained.has(prior.tile)) continue;
      const opacity = opacityAt(prior, timestamp);
      if (opacity <= 0 || Math.fround(opacity) < cutoff) continue;
      if (!next.some((tile) => related(tile, prior.tile))) continue;
      outgoing.push(
        prior.to === 0 && !reversing(prior.tile)
          ? prior
          : {
              tile: prior.tile,
              from: opacity,
              to: 0,
              start: timestamp,
            },
      );
    }
    const ranges = next.map((tile): RangeFade => {
      const prior = previous.get(tile);
      if (prior?.to === 1 && !reversing(tile)) return prior;
      // A late sibling joins the parent fade at its current opacity.
      const parent = outgoing.find((range) => related(tile, range.tile));
      const from = prior ? opacityAt(prior, timestamp) : parent ? 0 : 1;
      return {
        tile,
        from,
        to: 1,
        start: prior ? timestamp : (parent?.start ?? timestamp),
      };
    });
    ranges.push(...outgoing);
    let start = -Infinity;
    for (const range of ranges) {
      if (range.from !== range.to) start = Math.max(start, range.start);
    }
    if (cutFadeProgress(start, timestamp) < 1) return { ranges, start };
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

  const storageBytes = (residentPages: Residency) => {
    const store = residentPages.storage();
    return store
      ? store.getByteLength() +
          store.getHarmonicsPageByteLength() * store.getPageCount()
      : 0;
  };

  const updateVisiblePages = (viewCamera: SceneCamera, timeMs: number) => {
    const amount = fade ? progress(fade, timeMs) : 1;
    const deviceSort = preparedPages?.gpuSort;
    if (preparedPages && deviceSort) {
      const sortRange = deviceSort.keyBits
        ? quantizedRange(presented, viewCamera.eye, deviceSort.distanceRange)
        : undefined;
      const sortChanged = sortRange !== deviceSort.distanceRange;
      if (fade || sortChanged) {
        preparedPages = {
          ...preparedPages,
          gpuSort: sortChanged
            ? {
                ...deviceSort,
                distanceRange: sortRange,
              }
            : deviceSort,
          rangeOpacities: fade ? rangeOpacities(fade, timeMs) : undefined,
        };
        mapper.setPreparedPointPages(preparedPages);
      }
    }
    if (fade && amount < 1) resources.invalidate();
  };

  const layer = {
    pass: "splat",
    setTiles(load: readonly SplatTilePages[], show: readonly SplatTilePages[]) {
      let degree = shOrder;
      for (const tile of load) {
        if (degree === 3) break;
        const required = splatTileHarmonicDegree(tile);
        if (required > degree) degree = required;
      }
      if (degree > shOrder) setHarmonicDegree(degree);
      pageList.setTiles(load, show);
      requested = show;
    },
    refreshOrigins(includes: (tile: SplatTilePages) => boolean) {
      pageList.refreshOrigins(includes);
      retiredPages?.pages.refreshOrigins(includes);
    },
    ready: (mapTile: SplatTilePages) => pageList.ready(mapTile),
    retain: (mapTile: SplatTilePages) => pageList.retain(mapTile),
    coverageCutoff,
    drawnTiles: () => drawn,
    visibleTiles,
    addTerrainCoverageSource(includes: (tile: SplatTilePages) => boolean) {
      const coverage = createSplatTerrainCoverage({
        visible: () => visibleTiles().filter(includes),
        storage: () => visibleResidency().storage(),
        slots: (tile) => visibleResidency().record(tile)?.slots,
        alphaCutoff: coverageCutoff,
      });
      coverageSources.add(coverage);
      return {
        invalidateBounds: coverage.invalidateBounds,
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
            for (const residency of [pageList, retiredPages?.pages]) {
              const state = residency?.record(tile);
              const slotIndex = state?.slots[page];
              if (slotIndex !== undefined && state?.ready)
                residency!.storage()?.writeTuples(slotIndex, 0, target);
            }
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
      const opacities = preparedPages?.rangeOpacities;
      let first = 0;
      const pages = presented.flatMap((tile) => {
        const opacity = opacities?.[first] ?? 1;
        first += tile.pages.length;
        if (opacity <= 0 || (includes && !includes(tile))) return [];
        return tile.pages.map(({ origin, tuples }) => ({
          origin,
          tuples,
          opacity,
        }));
      });
      if (!pages.length) return null;
      const hit = pickGaussian(
        camera,
        x,
        y,
        pages,
        mapper.getLowpassMatrix(),
        mapper.getAlphaCutoff(),
      );
      return hit?.status === "hit" ? hit : null;
    },
    prepare() {
      const device = options.device();
      if (!device) return;
      const resource = device.getHandle();
      if (coverageSources.size && resource) splatCoveragePipeline(resource);
      const removed = retiredPages?.pages.storage()?.getDevice();
      if (removed && removed !== device) release();
      for (const mapTile of presented) retiredPages?.pages.retain(mapTile);
      pageList.prepare(device);
    },
    commit({ camera: viewCamera, timestamp: timeMs }: FrameContext) {
      const store = pageList.storage();
      const maxPages = pageList.maxPages();
      const readyToDraw = requested.every(layer.ready);
      const swap = retiredPages !== undefined && readyToDraw;
      if (retiredPages && (!readyToDraw || !store || !sorter)) {
        updateVisiblePages(viewCamera, timeMs);
        return;
      }
      if (!store || !sorter) return;
      const destination = readyToDraw ? requested : drawn;
      const sameCut = !swap && sameTiles(destination, drawn);
      const amount = fade ? progress(fade, timeMs) : 1;
      if (
        sameCut &&
        !previousSorter &&
        !sorter.getFailure() &&
        (!fade || amount < 1)
      ) {
        updateVisiblePages(viewCamera, timeMs);
        return;
      }
      const budget = Math.min(
        (typeof options.maximumSplats === "function"
          ? options.maximumSplats()
          : options.maximumSplats) ?? fallbackBudgets.splats,
        maxPages * SPLAT_PAGE_TUPLES,
      );
      const targetCount = countSplats(destination);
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

      // Old tiles are absent from the new storage, so a crossfade is
      // impossible.
      const fadeStep = swap
        ? undefined
        : sameCut
          ? amount < 1
            ? fade
            : undefined
          : replacementFade(destination, timeMs);
      const visible = fadeStep
        ? fadeStep.ranges.map(({ tile }) => tile)
        : destination;
      if (targetCount) {
        const buffer = store.getBuffer()?.getHandle();
        if (!buffer) return;
        const count = fadeStep ? countSplats(visible) : targetCount;
        const sortCapacity = Math.max(budget, count);
        const failure = sorter.getFailure();
        if (failure) {
          if (
            recovery?.capacity === sortCapacity &&
            sameTiles(recovery.tiles, destination)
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
          recovery = {
            tiles: destination,
            capacity: sortCapacity,
            reported: false,
          };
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
          pageList.record(tile)!.slots.forEach((slot, i) => {
            ranges.push(slot, 0, splatPageCount(tile.pages[i]!));
          });
        const gpuSort: PreparedPointPages["gpuSort"] = {
          preparedSorter: sorter,
          maxScratchBytes: maximumBytes,
          keyBits,
          distanceRange: keyBits
            ? quantizedRange(
                visible,
                viewCamera.eye,
                preparedPages?.gpuSort?.distanceRange,
              )
            : undefined,
          onFallback: (reason) => fail(new Error(reason)),
        };
        preparedPages = {
          storage: store,
          ranges: Uint32Array.from(ranges),
          gpuSort,
          rangeOpacities: fadeStep
            ? rangeOpacities(fadeStep, timeMs)
            : undefined,
        };
        mapper.setPreparedPointPages(preparedPages);
      } else {
        preparedPages = undefined;
        mapper.setPreparedPointPages(null);
      }
      previousSorter?.release();
      previousSorter = undefined;
      releaseOldPages();
      fade = fadeStep;
      presented = visible;
      pageList.presentationChanged();
      actor.setVisibility(targetCount > 0);
      drawn = destination;
      if (fade) resources.invalidate();
    },
    residentBytes: () =>
      storageBytes(pageList) +
      (sorter?.getScratchBytes() ?? 0) +
      (previousSorter?.getScratchBytes() ?? 0) +
      (retiredPages
        ? storageBytes(retiredPages.pages) +
          retiredPages.sorters.reduce(
            (total, removed) => total + (removed?.getScratchBytes() ?? 0),
            0,
          )
        : 0),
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
    refreshOrigins(includes: (tile: SplatTilePages) => boolean): void;
    ready(tile: SplatTilePages): boolean;
    retain(tile: SplatTilePages): void;
    /** Incoming pages must use this terrain cutoff. */
    readonly coverageCutoff: number;
    drawnTiles(): readonly SplatTilePages[];
    visibleTiles(): readonly SplatTilePages[];
    addTerrainCoverageSource(includes: (tile: SplatTilePages) => boolean): {
      invalidateBounds(): void;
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

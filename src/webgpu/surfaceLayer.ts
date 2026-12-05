import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";

import { indexCoverageDescendants } from "../core/coverage";
import type { Vec3 } from "../core/geometry";
import type { MemoryPool } from "../core/memoryPool";
import { resourcePolicyError, type MemoryLease } from "../core/memoryResources";
import { boxIntersectsPlanes } from "../core/orientedBox";
import { RASTER_GRID_SIDE, type RasterImage } from "../core/rasterImagery";
import type { FrameContext, RenderLayer } from "../core/renderLayer";
import {
  layoutSurfaceClips,
  prepareFootprints,
  type SurfaceClipLayout,
  type SurfaceFootprint,
} from "../core/surfaceClipping";
import {
  pickSurface,
  surfaceHeightAt,
  type SurfaceHit,
} from "../core/surfacePicking";
import {
  cameraRelativeOffset,
  cullingPlanes,
  viewRotationMatrix,
} from "../core/sceneCamera";
import { sceneToGeodetic, type SceneFrame } from "../core/sceneFrame";
import type {
  Submission,
  SubmissionScheduler,
} from "../core/submissionScheduler";
import {
  patchReferenceHeight,
  patchVertexCount,
  type SurfacePatch,
} from "../core/surfacePatch";
import {
  createSurfaceSeamStitcher,
  packSurfaceSeam,
} from "../core/surfaceSeams";
import {
  latitudeToMercatorY,
  tileAncestorKeys,
  tileKey,
  type TileId,
} from "../core/webMercator";
import { createRasterEdgeLayout } from "./rasterEdges";
import { rasterTileBytes } from "./rasterMipmaps";
import {
  createRasterLayer,
  MAX_ENCODED_RASTER_PAGES,
  RASTER_EDGE_FLAG,
  rasterCell,
  type RasterPageOptions,
  type RasterPatchCells,
} from "./rasterPage";
import {
  appendRasterSubtree,
  RASTER_BYTES_PER_IMAGE,
  RASTER_NODE_BYTES,
  rasterCellIntersectsPlanes,
} from "./rasterRefinement";
import {
  MAX_RASTER_LAYERS,
  newSurfaceMapper,
  PATCH_RECORD_BYTES,
  type SurfaceDrawState,
} from "./surfaceMapper";

import { createSurfaceStorage } from "./surfaceStorage";

type Rgba = readonly [number, number, number, number];

export type SurfaceEntry = {
  /** Stable identity for residency; usually the tile key. */
  readonly id: string;
  /** Replace this immutable patch object to publish a new geometry revision. */
  readonly patch: SurfacePatch;
  readonly colorA: Rgba;
  readonly colorB: Rgba;
  /** Patch u below which `colorA` is used. */
  readonly split: number;
  /** Checker cells per side for orientation; 0 for none. */
  readonly checks: number;
};

export type SurfaceLayerOptions = {
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly device: () => GPUDevice | null;
  readonly submissions: SubmissionScheduler;
  readonly memory: MemoryPool;
  readonly segments: number;
  /** Patch slots in the vertex pool. */
  readonly capacity: number;
  readonly capMode?: "stretch" | "flat";
  readonly rasterLayers?: readonly RasterPageOptions[];
  readonly capColor?: Rgba;
  readonly referenceHeight?: (
    longitude: number,
    latitude: number,
    patchHeight: number | undefined,
  ) => number | undefined;
  /** Match the boundary of a finer terrain patch to its resident coarser neighbor. */
  readonly stitchLodEdges?: boolean;
};

export type SurfaceLayer = RenderLayer & {
  setEntries(
    entries: readonly SurfaceEntry[],
    images?: readonly (readonly RasterImage[])[],
    targets?: readonly (readonly TileId[])[],
  ): void;
  /** Replace the terrain exclusions with the footprints of the meshes being drawn. */
  setClipFootprints(footprints: readonly SurfaceFootprint[]): void;
  capacityBytes(): number;
  /** Geometry and the first texture array of each imagery layer. */
  minimumBytes(): number;
  presentedFrame(): SurfacePresentation | null;
  pick(cssX: number, cssY: number): SurfaceHit | undefined;
  heightAt(frame: SceneFrame, point: Vec3): number | undefined;
  /** Terrain clearance measured above the ellipsoid, before mesh chord sag. */
  referenceHeightAt(frame: SceneFrame, point: Vec3): number | undefined;
};

type PresentedSurfaceEntry = SurfaceEntry & { readonly rasterTile?: TileId };

export type SurfacePresentation = FrameContext & {
  /** Exact entries and geometry revisions submitted with this frame's camera. */
  readonly entries: readonly PresentedSurfaceEntry[];
};

type Resident = {
  slot: number;
  uploaded?: SurfacePatch;
  pending?: { patch: SurfacePatch; submission: Submission };
};

type SurfacePage = {
  device: GPUDevice;
  positions: GPUBuffer;
  uvs: GPUBuffer;
  patches: GPUBuffer;
  lease: MemoryLease;
  residents: Map<string, Resident>;
  free: number[];
};

type CoverageSwap = {
  readonly before: readonly SurfaceEntry[];
  readonly after: readonly SurfaceEntry[];
  readonly coarsening: boolean;
};

const coverageSwaps = (
  presented: readonly SurfaceEntry[],
  wanted: readonly SurfaceEntry[],
  wantedIds: ReadonlySet<string>,
): CoverageSwap[] => {
  const beforeIds = new Set(presented.map(({ id }) => id));
  const departing = presented.filter(({ id }) => !wantedIds.has(id));
  const arriving = wanted.filter(({ id }) => !beforeIds.has(id));
  if (!departing.length || !arriving.length) return [];
  const byAncestor = (cut: readonly SurfaceEntry[]) =>
    indexCoverageDescendants(cut, ({ patch }) => tileAncestorKeys(patch.tile));
  const previousDescendants = byAncestor(departing);
  const nextDescendants = byAncestor(arriving);
  const groups: CoverageSwap[] = [];
  for (const entry of departing) {
    const descendants = nextDescendants.get(tileKey(entry.patch.tile));
    if (descendants)
      groups.push({ before: [entry], after: descendants, coarsening: false });
  }
  for (const entry of arriving) {
    const descendants = previousDescendants.get(tileKey(entry.patch.tile));
    if (descendants)
      groups.push({ before: descendants, after: [entry], coarsening: true });
  }
  return groups;
};

const POSITION_BYTES = 16;
const UV_BYTES = 8;

export const createSurfaceLayer = (
  options: SurfaceLayerOptions,
): SurfaceLayer => {
  const rasterOptions = options.rasterLayers ?? [];
  if (rasterOptions.length > MAX_RASTER_LAYERS) {
    throw new RangeError(
      `A surface supports up to ${MAX_RASTER_LAYERS} raster layers`,
    );
  }
  const mapper = newSurfaceMapper();
  const actor = vtkActor.newInstance({ pickable: false, useBounds: false });
  actor.setMapper(mapper as never);
  options.renderer.addActor(actor);
  const vertices = patchVertexCount(options.segments);
  const memory = options.memory.createOwner();
  const clipStorage = createSurfaceStorage(memory, "terrain footprint edges");
  const seamStorage = createSurfaceStorage(memory, "terrain stitched edges");
  const rasterEdgeStorage = createSurfaceStorage(
    memory,
    "surface raster edges",
  );
  let rasterEdgesFor = createRasterEdgeLayout();
  const finerStorage = createSurfaceStorage(
    memory,
    "surface raster refinement",
  );
  const refinementBytes = rasterOptions.reduce(
    (bytes, { capacity }) => bytes + capacity * RASTER_BYTES_PER_IMAGE,
    0,
  );
  const rasterPages = rasterOptions.map((page) =>
    createRasterLayer(page, options.memory, options.submissions),
  );
  let rasterDevice: GPUDevice | undefined;
  let activePage: SurfacePage | undefined;
  let replacementPage: SurfacePage | undefined;
  let wanted: readonly SurfaceEntry[] = [];
  let images: readonly (readonly RasterImage[])[] = [];
  let targets: readonly (readonly TileId[])[] = [];
  let presented: SurfacePresentation | null = null;
  let visiblePrevious: readonly SurfaceEntry[] = [];
  let footprints = prepareFootprints([]);
  let clipLayout:
    | {
        source: typeof footprints;
        keys: readonly string[];
        data: SurfaceClipLayout;
      }
    | undefined;
  let stitchSurfaceSeams = createSurfaceSeamStitcher();
  let seamLayout:
    | {
        source: readonly SurfacePatch[];
        stitched: ReadonlyMap<SurfacePatch, SurfacePatch>;
        offsets: ReadonlyMap<SurfacePatch, number>;
        packed: Float32Array<ArrayBuffer>;
      }
    | undefined;
  let uploadedClips: SurfaceClipLayout | undefined;
  let swaps: readonly CoverageSwap[] = [];
  const records = new ArrayBuffer(options.capacity * PATCH_RECORD_BYTES);
  const floats = new Float32Array(records);
  const words = new Uint32Array(records);
  const positionsBytes = options.capacity * vertices * POSITION_BYTES;
  const uvBytes = options.capacity * vertices * UV_BYTES;
  const geometryBytes = positionsBytes + uvBytes + records.byteLength;
  // One header per image and at most four spans per cell in the drawn cut.
  const rasterEdgeBytes =
    rasterOptions.reduce((bytes, { capacity }) => bytes + capacity * 16, 0) +
    (options.capacity * rasterOptions.length * RASTER_GRID_SIDE ** 2 +
      (3 * refinementBytes) / RASTER_NODE_BYTES) *
      4 *
      16;
  const minimumBytes = rasterOptions.reduce(
    (bytes, { tileSize, capacity, slotsPerPage = capacity }) =>
      bytes + rasterTileBytes(tileSize) * Math.min(slotsPerPage, capacity),
    geometryBytes,
  );
  const capacityBytes = rasterOptions.reduce(
    (bytes, page) => bytes + rasterTileBytes(page.tileSize) * page.capacity,
    geometryBytes + refinementBytes + rasterEdgeBytes,
  );

  const releasePage = (page: SurfacePage | undefined) => {
    if (!page) return;
    for (const resident of page.residents.values())
      resident.pending?.submission.cancel();
    page.positions.destroy();
    page.uvs.destroy();
    page.patches.destroy();
    page.lease.release();
  };

  const clipsFor = (
    entries: readonly SurfaceEntry[],
  ): SurfaceClipLayout | undefined => {
    if (!footprints.length) {
      clipLayout = undefined;
      return;
    }
    const tiles = entries.map(({ patch }) => patch.tile);
    const keys = tiles.map(tileKey);
    const cached = clipLayout;
    if (
      cached?.source === footprints &&
      cached.keys.length === keys.length &&
      keys.every((key, index) => key === cached.keys[index])
    )
      return cached.data;
    const data = layoutSurfaceClips(footprints, tiles);
    clipLayout = { source: footprints, keys, data };
    return data;
  };

  const seamsFor = (entries: readonly SurfaceEntry[]) => {
    if (!options.stitchLodEdges) return;
    const source = entries.map(({ patch }) => patch);
    const cached = seamLayout;
    if (
      cached?.source.length === source.length &&
      source.every((patch, index) => patch === cached.source[index])
    ) {
      return cached;
    }
    const stitched = stitchSurfaceSeams(source, cached?.stitched);
    const bands = [...stitched].map(
      ([patch, next]) => [patch, packSurfaceSeam(next)] as const,
    );
    const packed = new Float32Array(
      bands.reduce((count, [, band]) => count + band.length, 0),
    );
    const offsets = new Map<SurfacePatch, number>();
    let cursor = 0;
    for (const [patch, band] of bands) {
      packed.set(band, cursor);
      offsets.set(patch, cursor / 4 + 1);
      cursor += band.length;
    }
    seamLayout = { source, stitched, offsets, packed };
    return seamLayout;
  };

  const release = () => {
    mapper.setDrawState(null);
    presented = null;
    visiblePrevious = [];
    clipStorage.release();
    seamStorage.release();
    seamLayout = undefined;
    stitchSurfaceSeams = createSurfaceSeamStitcher();
    finerStorage.release();
    rasterEdgeStorage.release();
    rasterEdgesFor = createRasterEdgeLayout();
    uploadedClips = undefined;
    swaps = [];
    for (const raster of rasterPages) raster.release();
    releasePage(replacementPage);
    releasePage(activePage);
    replacementPage = activePage = undefined;
  };

  const allocatePage = (
    device: GPUDevice,
    replacing?: MemoryLease,
  ): SurfacePage | undefined => {
    const largestBuffer = Math.max(positionsBytes, uvBytes, records.byteLength);
    if (
      largestBuffer >
      Math.min(
        device.limits.maxStorageBufferBindingSize,
        device.limits.maxBufferSize,
      )
    ) {
      throw new RangeError("Surface buffer size exceeds the device limit");
    }
    let lease: MemoryLease;
    try {
      lease = memory.reserveRenderer(
        geometryBytes,
        replacing ? { replacing: [replacing] } : undefined,
      );
    } catch (error) {
      if (resourcePolicyError(error)) return undefined;
      throw error;
    }
    const created: GPUBuffer[] = [];
    const allocate = (label: string, size: number) => {
      const buffer = device.createBuffer({
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      created.push(buffer);
      return buffer;
    };
    try {
      return {
        device,
        lease,
        positions: allocate("surface positions", positionsBytes),
        uvs: allocate("surface uvs", uvBytes),
        patches: allocate("surface patches", records.byteLength),
        residents: new Map(),
        free: Array.from(
          { length: options.capacity },
          (_, i) => options.capacity - 1 - i,
        ),
      };
    } catch (error) {
      for (const buffer of created) buffer.destroy();
      lease.release();
      throw error;
    }
  };

  const updateGeometry = (
    page: SurfacePage,
    resident: Resident,
    patch: SurfacePatch,
  ) => {
    if (resident.pending?.patch === patch) return;
    resident.pending?.submission.cancel();
    resident.pending = undefined;
    if (resident.uploaded === patch) return;
    const submission = options.submissions.enqueue({
      bytes: vertices * (POSITION_BYTES + UV_BYTES),
      run: () => {
        resident.pending = undefined;
        const { device, positions, uvs } = page;
        const { offsets, uvs: uv } = patch;
        device.queue.writeBuffer(
          positions,
          resident.slot * vertices * POSITION_BYTES,
          offsets,
        );
        device.queue.writeBuffer(uvs, resident.slot * vertices * UV_BYTES, uv);
        resident.uploaded = patch;
      },
    });
    resident.pending = { patch, submission };
  };

  const evictUnwanted = (
    page: SurfacePage,
    retain: (id: string) => boolean,
  ) => {
    for (const [id, resident] of page.residents) {
      if (retain(id)) continue;
      resident.pending?.submission.cancel();
      page.residents.delete(id);
      page.free.push(resident.slot);
    }
  };

  const stage = (page: SurfacePage, entry: SurfaceEntry) => {
    let resident = page.residents.get(entry.id);
    if (!resident) {
      const slot = page.free.pop();
      if (slot === undefined) return;
      resident = { slot };
      page.residents.set(entry.id, resident);
    }
    updateGeometry(page, resident, entry.patch);
  };

  const geometryReady = (page: SurfacePage, entry: SurfaceEntry) =>
    page.residents.get(entry.id)?.uploaded === entry.patch;

  return {
    pass: "ground",
    setEntries(entries, rasterImages = [], rasterTargets = []) {
      wanted = entries;
      images = rasterImages;
      targets = rasterTargets;
    },
    setClipFootprints(next) {
      footprints = prepareFootprints(next);
    },
    capacityBytes: () => capacityBytes,
    minimumBytes: () => minimumBytes,
    presentedFrame: () => presented,
    pick(cssX, cssY) {
      if (!presented) return undefined;
      return pickSurface(
        presented.camera,
        presented.entries.map(({ patch }) => patch),
        cssX,
        cssY,
        uploadedClips,
      );
    },
    heightAt(frame, point) {
      if (!presented) return undefined;
      return surfaceHeightAt(
        frame,
        point,
        presented.entries.map(({ patch }) => patch),
        uploadedClips,
      );
    },
    referenceHeightAt(frame, point) {
      const { longitude, latitude } = sceneToGeodetic(frame, point);
      const x = (longitude + Math.PI) / (2 * Math.PI);
      const y = Math.max(0, Math.min(1, latitudeToMercatorY(latitude)));
      let height: number | undefined;
      let zoom = -1;
      for (const { patch } of presented?.entries ?? []) {
        if (patch.tile.z <= zoom) continue;
        const candidate = patchReferenceHeight(patch, x, y);
        if (candidate === undefined) continue;
        height = candidate;
        zoom = patch.tile.z;
      }
      return options.referenceHeight?.(longitude, latitude, height) ?? height;
    },
    prepare({ camera }) {
      const device = options.device();
      if (!wanted.length) {
        release();
        return;
      }
      if (!device) return;
      if (activePage && activePage.device !== device) release();
      if (rasterDevice !== device) {
        const arrays = rasterPages.reduce(
          (count, layer) => count + layer.arrayCount(device),
          0,
        );
        const limit = Math.min(
          device.limits.maxSampledTexturesPerShaderStage,
          device.limits.maxSamplersPerShaderStage,
          MAX_ENCODED_RASTER_PAGES,
        );
        if (arrays > limit)
          throw new RangeError(
            `Raster layers need ${arrays} texture arrays, device supports ${limit}`,
          );
        rasterDevice = device;
      }
      activePage ??= allocatePage(device);
      if (!activePage) return;
      const previous = presented?.entries ?? [];
      const planes =
        presented?.camera === camera ? undefined : cullingPlanes(camera);
      visiblePrevious = planes
        ? previous.filter(({ patch }) =>
            boxIntersectsPlanes(patch.bounds, planes),
          )
        : previous;
      const visiblePatches = new Map(
        visiblePrevious.map(({ patch }) => [tileKey(patch.tile), patch]),
      );
      let rasterPlanes = planes;
      const previouslyVisible = (key: string, cell: TileId) => {
        const patch = visiblePatches.get(key);
        return (
          patch !== undefined &&
          rasterCellIntersectsPlanes(
            patch,
            cell,
            (rasterPlanes ??= cullingPlanes(camera)),
          )
        );
      };
      const ids = new Set(wanted.map((entry) => entry.id));
      swaps = coverageSwaps(visiblePrevious, wanted, ids);
      const protectedIds = new Set(
        swaps.flatMap(({ before }) => before.map(({ id }) => id)),
      );
      const needsReplacementPage =
        protectedIds.size > 0 &&
        ids.size <= options.capacity &&
        ids.size + protectedIds.size > options.capacity;
      if (needsReplacementPage) {
        replacementPage ??= allocatePage(device, activePage.lease);
      } else if (replacementPage) {
        releasePage(replacementPage);
        replacementPage = undefined;
      }
      if (replacementPage) {
        evictUnwanted(replacementPage, (id) => ids.has(id));
        for (const entry of wanted) stage(replacementPage, entry);
      } else {
        const page = activePage;
        evictUnwanted(page, (id) => ids.has(id) || protectedIds.has(id));
        const replacements = new Set(
          swaps.flatMap(({ after }) => after.map(({ id }) => id)),
        );
        for (const { after } of swaps) {
          const missing = after.filter(({ id }) => !page.residents.has(id));
          if (missing.length <= page.free.length) {
            for (const entry of after) stage(page, entry);
          }
        }
        for (const entry of wanted) {
          if (!replacements.has(entry.id)) stage(page, entry);
        }
      }

      // Admit geometry coverage before imagery so the next view can use
      // its resident textures even when new raster uploads need another frame.
      const patches = wanted.map(({ patch }) => patch.tile);
      rasterPages.forEach((raster, index) =>
        raster.prepare(
          device,
          images[index] ?? [],
          patches,
          targets[index] ?? [],
          previouslyVisible,
          finerStorage.residentBytes() > 0,
        ),
      );
    },
    commit(context) {
      if (!activePage) return;
      const { camera } = context;
      const { device } = activePage;
      const bindingLimit =
        Math.floor(
          Math.min(
            device.limits.maxStorageBufferBindingSize,
            device.limits.maxBufferSize,
            2 ** 24 * RASTER_NODE_BYTES,
          ) / RASTER_NODE_BYTES,
        ) * RASTER_NODE_BYTES;
      // Positions, UVs, patch records, clips, seams, and the refinement table.
      const finerCapacity =
        device.limits.maxStorageBuffersPerShaderStage >= 6
          ? Math.min(refinementBytes, bindingLimit)
          : 0;
      let finerAvailable: boolean | undefined;
      const reserveFiner = () => {
        // Keep capacity for all atlas paths once admitted, so a new view can
        // publish finer cells without displacing the previous table.
        finerAvailable ??=
          finerCapacity > 0 &&
          Boolean(finerStorage.reserve(device, finerCapacity));
        return finerAvailable;
      };
      const canPresent = (swap: CoverageSwap) =>
        !swap.coarsening ||
        swap.after.every(({ patch }) =>
          rasterPages.every((raster) =>
            raster.preserves(patch.tile, reserveFiner),
          ),
        );
      let drawEntries = wanted;
      if (replacementPage) {
        const next = replacementPage;
        if (
          swaps.every(canPresent) &&
          wanted.every((entry) => geometryReady(next, entry))
        ) {
          const previous = activePage;
          activePage = next;
          replacementPage = undefined;
          swaps = [];
          releasePage(previous);
        } else {
          drawEntries = visiblePrevious;
        }
      }
      const page = activePage;
      const drawn: PresentedSurfaceEntry[] = [];
      const pendingReplacement = new Set<string>();
      const stillVisible: SurfaceEntry[] = [];
      for (const swap of replacementPage ? [] : swaps) {
        const { before, after } = swap;
        if (
          !before.every(({ id }) => page.residents.get(id)?.uploaded) ||
          (canPresent(swap) &&
            after.every((entry) => geometryReady(page, entry)))
        )
          continue;
        stillVisible.push(...before);
        for (const { id } of after) pendingReplacement.add(id);
      }
      // Old geometry may still sample a coarser image that the new cut
      // can dispense with. Retire that image only with the geometry handoff.
      if (
        !replacementPage &&
        !pendingReplacement.size &&
        wanted.every((entry) => geometryReady(page, entry))
      ) {
        for (const raster of rasterPages) raster.retireUnused(reserveFiner);
      }
      const entries = [
        ...drawEntries.filter(({ id }) => !pendingReplacement.has(id)),
        ...stillVisible,
      ];
      const patches = entries.flatMap(({ id }) => {
        const uploaded = page.residents.get(id)?.uploaded;
        return uploaded ? [uploaded.tile] : [];
      });
      const finerSamples =
        finerCapacity > 0 && finerAvailable !== false
          ? rasterPages.map((raster) => raster.fineSamples(patches))
          : [];
      const hasFinerSamples = finerSamples.some(Boolean);
      const rasterSamplers = rasterPages.map((raster) => raster.sampler());
      const finerRecords: number[] = [];
      const finerRoots: { offset: number; index: number; layer: number }[] = [];
      const bindings = rasterPages.map(() => [] as RasterPatchCells[]);
      const finerBindings = rasterPages.map(
        () => new Map<string, RasterPatchCells>(),
      );
      const finerCoarsest: (TileId | undefined)[] = [];
      for (const entry of entries) {
        const resident = page.residents.get(entry.id);
        if (!resident?.uploaded) continue;
        const patch = resident.uploaded;
        const patchKey = tileKey(patch.tile);
        const base = (drawn.length * PATCH_RECORD_BYTES) / 4;
        floats.set(cameraRelativeOffset(patch.origin, camera.eye), base);
        floats.set(entry.colorA, base + 4);
        floats.set(entry.colorB, base + 8);
        floats[base + 12] = entry.split;
        floats[base + 13] = entry.checks;
        words[base + 16] = resident.slot * vertices;
        let coarsest: TileId | undefined;
        let refinedCoarsest: TileId | undefined;
        rasterSamplers.forEach((sampleCell, index) => {
          const detail = finerSamples[index];
          const cells: RasterPatchCells["cells"][number][] = [];
          let refined: RasterPatchCells["cells"][number][] | undefined;
          const rasterOffset = base + 20 + index * RASTER_GRID_SIDE ** 2 * 4;
          for (let row = 0; row < RASTER_GRID_SIDE; row += 1) {
            for (let column = 0; column < RASTER_GRID_SIDE; column += 1) {
              const region = rasterCell(patch.tile, column, row);
              const sample = sampleCell(patch.tile, region);
              const cell = rasterOffset + (row * RASTER_GRID_SIDE + column) * 4;
              const fine = detail?.get(tileKey(region));
              if (fine) {
                refined ??= [...cells];
                const root = appendRasterSubtree(
                  finerRecords,
                  region,
                  sample,
                  fine,
                  refined,
                );
                finerRoots.push({
                  offset: cell + 3,
                  index: root,
                  layer: index,
                });
              } else if (sample) {
                refined?.push(sample);
              }
              if (sample) {
                cells.push(sample);
                floats[cell] = sample.u;
                floats[cell + 1] = sample.v;
                floats[cell + 2] = sample.scale;
                floats[cell + 3] = sample.address;
                if (!coarsest || sample.tile.z < coarsest.z)
                  coarsest = sample.tile;
              } else {
                floats[cell + 3] = 0;
              }
            }
          }
          if (cells.length) bindings[index]!.push({ patch: patchKey, cells });
          if (refined)
            finerBindings[index]!.set(patchKey, {
              patch: patchKey,
              cells: refined,
            });
          if (hasFinerSamples) {
            for (const { image } of refined ?? cells)
              if (!refinedCoarsest || image.tile.z < refinedCoarsest.z)
                refinedCoarsest = image.tile;
          }
        });
        finerCoarsest.push(refinedCoarsest);
        drawn.push({
          ...entry,
          patch,
          rasterTile: coarsest,
        });
      }
      const layout = clipsFor(drawn);
      const clipping = clipStorage.write(page.device, layout?.records);
      uploadedClips = clipping ? layout : undefined;
      const seams = seamsFor(drawn);
      const stitched = seamStorage.write(page.device, seams?.packed);
      const finerData = finerRecords.length
        ? Float32Array.from(finerRecords)
        : undefined;
      const finerRaster =
        finerData && finerData.byteLength <= finerCapacity && reserveFiner()
          ? finerStorage.reserve(device, finerData.byteLength)
          : undefined;
      if (finerRaster)
        for (const { offset, index } of finerRoots) floats[offset] = -index;
      const rasterCoverage = rasterPages.map((raster, index) => {
        const normal = bindings[index]!;
        const detail = finerBindings[index]!;
        if (!finerRaster || !detail.size) {
          raster.presented(normal);
          return normal;
        }
        const kept = normal.map((record) => {
          const refined = detail.get(record.patch);
          detail.delete(record.patch);
          return refined ?? record;
        });
        const displayed = [...kept, ...detail.values()];
        raster.presented(displayed);
        return displayed;
      });
      const rasterTextures = rasterPages.flatMap((page, layer) =>
        page.textures().map((entry) => ({ ...entry, layer })),
      );
      const edgeLayout = rasterEdgesFor(rasterCoverage, rasterTextures);
      const rasterEdges = rasterEdgeStorage.write(device, edgeLayout?.records);
      if (rasterEdges && edgeLayout) {
        const layerStride = RASTER_GRID_SIDE ** 2 * 4;
        const patchStride = PATCH_RECORD_BYTES / 4;
        for (const [layer, addresses] of edgeLayout.addresses.entries()) {
          if (!addresses.size) continue;
          for (let patch = 0; patch < drawn.length; patch += 1) {
            const start = patch * patchStride + 23 + layer * layerStride;
            for (let cell = start; cell < start + layerStride; cell += 4) {
              if (addresses.has(floats[cell]!))
                floats[cell]! += RASTER_EDGE_FLAG;
            }
          }
        }
        if (finerData && finerRaster) {
          const nodeWords = RASTER_NODE_BYTES / Float32Array.BYTES_PER_ELEMENT;
          for (const [i, { index, layer }] of finerRoots.entries()) {
            const addresses = edgeLayout.addresses[layer]!;
            if (!addresses.size) continue;
            const end = finerRoots[i + 1]?.index;
            const stop =
              end === undefined ? finerData.length : (end - 1) * nodeWords;
            for (
              let word = (index - 1) * nodeWords + 3;
              word < stop;
              word += nodeWords
            ) {
              if (addresses.has(finerData[word]!))
                finerData[word]! += RASTER_EDGE_FLAG;
            }
          }
        }
      }
      if (finerRaster) finerStorage.write(device, finerData);
      const visible = drawn.map((entry, index) => {
        const { patch } = entry;
        const range = uploadedClips?.ranges.get(tileKey(patch.tile));
        const base = (index * PATCH_RECORD_BYTES) / 4;
        words[base + 17] = range?.[0] ?? 0;
        words[base + 18] = range?.[1] ?? 0;
        words[base + 19] = stitched ? (seams?.offsets.get(patch) ?? 0) : 0;
        const next = stitched && seams?.stitched.get(patch);
        return {
          ...entry,
          patch: next || patch,
          rasterTile: finerRaster ? finerCoarsest[index] : entry.rasterTile,
        };
      });
      page.device.queue.writeBuffer(
        page.patches,
        0,
        records,
        0,
        drawn.length * PATCH_RECORD_BYTES,
      );
      presented = { ...context, entries: visible };
      const state: SurfaceDrawState = {
        patches: page.patches,
        positions: page.positions,
        uvs: page.uvs,
        clipping,
        stitched,
        finerRaster,
        instanceCount: drawn.length,
        segments: options.segments,
        viewRotation: viewRotationMatrix(camera),
        capMode: options.capMode ?? "flat",
        rasterEdges,
        rasterTextures: rasterTextures.map((entry, index) => ({
          ...entry,
          edgeOffset: rasterEdges
            ? edgeLayout?.textureOffsets[index]
            : undefined,
        })),
        capColor: options.capColor ?? [0.85, 0.88, 0.92, 1],
      };
      mapper.setDrawState(state);
    },
    residentBytes: () =>
      [activePage, replacementPage].reduce(
        (bytes, page) =>
          bytes +
          (page ? page.positions.size + page.uvs.size + page.patches.size : 0),
        rasterPages.reduce(
          (bytes, page) => bytes + page.residentBytes(),
          clipStorage.residentBytes() +
            seamStorage.residentBytes() +
            finerStorage.residentBytes() +
            rasterEdgeStorage.residentBytes(),
        ),
      ),
    releaseGraphicsResources: release,
    dispose() {
      release();
      options.renderer.removeActor(actor);
      actor.delete();
      mapper.delete();
      memory.close();
    },
  };
};

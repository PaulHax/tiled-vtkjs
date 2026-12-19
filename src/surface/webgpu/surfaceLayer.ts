import { surfaceBridges } from "./surfaceBridges";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import type { TerrainCoverageBinding } from "../../webgpu/terrainCoverage";
import { MAX_RASTER_LAYERS } from "../../webgpu/surfaceTextureSlots";
import type { Attribution } from "../../core/attribution";
import type { Vec3 } from "../../core/geometry";
import { boxIntersectsPlanes } from "../../core/orientedBox";
import {
  createProjectionDraws,
  type ProjectedViews,
} from "../../webgpu/projectedImages";
import type { ImageryTile } from "../imagery";
import type { FrameContext, RenderLayer } from "../../core/renderLayer";
import { cullingPlanes, viewRotationMatrix } from "../../core/sceneCamera";
import { sceneToGeodetic, type SceneFrame } from "../../core/sceneFrame";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import {
  layoutSurfaceClips,
  prepareFootprints,
  type SurfaceClipLayout,
  type SurfaceFootprint,
} from "../surfaceClipping";
import {
  MAXIMUM_SHIFT,
  patchWindow,
  windowHeightRange,
} from "../surfaceGround";
import type { SurfaceDraw } from "../surfaceMember";
import {
  patchReferenceHeight,
  patchVertexCount,
  type SurfacePatch,
} from "../surfacePatch";
import {
  pickSurface,
  surfaceHeightAt,
  type SurfaceHit,
} from "../surfacePicking";
import {
  latitudeToMercatorY,
  tileKey,
  tileParent,
  type TileId,
} from "../../core/webMercator";
import {
  createRasterPages,
  rasterTransform,
  type RasterBinding,
  type RasterPageOptions,
  type RasterTexturePages,
} from "./rasterPage";
import { newSurfaceMapper, PATCH_RECORD_BYTES } from "./surfaceMapper";

type Rgba = readonly [number, number, number, number];
const white: Rgba = [0.85, 0.88, 0.92, 1];
const fadeSeconds = 0.25;

export type SurfaceEntry = SurfaceDraw & {
  readonly id: string;
  readonly colorA: Rgba;
  readonly colorB: Rgba;
  readonly split: number;
  readonly checks: number;
};

export type SurfaceLayerOptions = {
  readonly member?: string;
  readonly onError?: (error: unknown) => void;
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly device: () => GPUDevice | undefined;
  readonly resources: ResourcePipeline;
  readonly segments: number;
  /** Concurrent draw limit. */
  readonly capacity: number;
  readonly capMode?: "stretch" | "flat";
  readonly depth?: "occluding" | "backdrop";
  readonly rasterLayers?: readonly RasterPageOptions[];
  readonly projectedImages?: ProjectedViews;
  readonly terrainCoverage?: () => TerrainCoverageBinding | undefined;
  readonly replacementHeight?: (point: Vec3) => number | undefined;
  readonly capColor?: Rgba;
  readonly residentReferenceHeight?: (
    longitude: number,
    latitude: number,
  ) => { height: number; zoom: number } | undefined;
  readonly referenceHeight?: (
    longitude: number,
    latitude: number,
    patchHeight: number | undefined,
  ) => number | undefined;
};

type DisplayedPatch = SurfaceEntry & {
  readonly rasterTile?: TileId;
  /** One binding per imagery layer. */
  readonly images?: readonly (ImageryTile | undefined)[];
};

export type SurfacePresentation = FrameContext & {
  readonly entries: readonly DisplayedPatch[];
};

export type SurfaceLayerStats = {
  readonly selected: number;
  readonly presented: number;
  /** Selected patches above the draw capacity. An oversized cut is rejected. */
  readonly dropped: number;
};

type GroundProbe =
  | { readonly terrain: SurfaceHit; readonly replacementHeight?: undefined }
  | {
      readonly point: Vec3;
      readonly replacementHeight: number;
      readonly terrain?: undefined;
    };

export type GroundHeightRange = {
  readonly minimum: number;
  readonly maximum: number;
};

export type SurfaceLayer = RenderLayer & {
  /** Change depth and opacity without replacing resident tiles. Invalidate the scene after updating. */
  setDisplay(depth: "occluding" | "backdrop", opacity: number): void;
  stats(): SurfaceLayerStats;
  setEntries(
    entries: readonly SurfaceEntry[],
    bitmaps?: readonly (readonly ImageryTile[])[],
  ): void;
  setClipFootprints(footprints: readonly SurfaceFootprint[]): void;
  /** Drop evicted data from the painter. */
  releaseImagery(mapLayer: number, payload: unknown): void;
  presentedFrame(): SurfacePresentation | null;
  transitioning(): boolean;
  attributions(): readonly Attribution[];
  pick(cssX: number, cssY: number): SurfaceHit | undefined;
  probeGround(cssX: number, cssY: number): GroundProbe | undefined;
  heightAt(frame: SceneFrame, point: Vec3): number | undefined;
  /** Interpolate ellipsoidal elevation directly on the finest visible grid. */
  groundHeightAt(lon: number, lat: number): number | undefined;
  /**
   * Height limits inside a rectangle in radians, or undefined if no drawn tile
   * overlaps.
   */
  groundHeightRange(
    west: number,
    south: number,
    eastward: number,
    northward: number,
  ): GroundHeightRange | undefined;
  referenceHeightAt(frame: SceneFrame, point: Vec3): number | undefined;
};

type Fade = {
  previous?: RasterBinding;
  current?: RasterBinding;
  start: number;
};

/** Shared vertex range. */
type CachedPatch = {
  readonly slot: number;
  cancel?: () => void;
  upload?: () => void;
};

/** Draw-specific window, tint and imagery. */
type InstanceData = {
  readonly slot: number;
  fades: Fade[];
  entry?: SurfaceEntry;
  geometry?: number;
  bridges?: Uint32Array;
  clip?: readonly [number, number];
};

type Buffers = {
  readonly device: GPUDevice;
  positions: GPUBuffer;
  readonly records: GPUBuffer;
  readonly indices: GPUBuffer;
  clipping: GPUBuffer;
};

let nextLayer = 0;

// Geometry storage doubles from this size.
const STARTING_GEOMETRY_CAPACITY = 64;

const tileContains = (mapTile: TileId, tileX: number, tileY: number) => {
  const count = 2 ** mapTile.z;
  const u = tileX * count - mapTile.x;
  const v = tileY * count - mapTile.y;
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
};

const intersectsTile = (
  mapTile: TileId,
  localX1: number,
  localY1: number,
  localX2: number,
  localY2: number,
) => {
  const count = 2 ** mapTile.z;
  return (
    localX2 * count >= mapTile.x &&
    localX1 * count <= mapTile.x + 1 &&
    localY2 * count >= mapTile.y &&
    localY1 * count <= mapTile.y + 1
  );
};

/**
 * Sample the finest visible tile at normalized Mercator coordinates and report
 * its grid zoom.
 */
const finestHeight = (items: readonly SurfaceEntry[], x: number, y: number) => {
  let elevation: number | undefined;
  let finestTileZoom = -1;
  let zoomLevel = -1;
  for (const { tile: mapTile, patch: surfacePatch } of items) {
    if (mapTile.z <= finestTileZoom || !tileContains(mapTile, x, y)) continue;
    const option = patchReferenceHeight(surfacePatch, x, y);
    if (option === undefined) continue;
    elevation = option;
    finestTileZoom = mapTile.z;
    zoomLevel = surfacePatch.tile.z;
  }
  return { height: elevation, zoom: zoomLevel };
};

export const createSurfaceLayer = (
  options: SurfaceLayerOptions,
): SurfaceLayer => {
  const rasterOptions = options.rasterLayers ?? [];
  if (rasterOptions.length > MAX_RASTER_LAYERS)
    throw new RangeError("Too many surface raster layers");
  let depth = options.depth ?? "occluding";
  let opacity = 1;
  let excluded = false;
  const surfaceVisible = () => !excluded && opacity > 0;
  const mapper = newSurfaceMapper();
  const actor = vtkActor.newInstance({ pickable: false, useBounds: false });
  actor.setMapper(mapper as never);
  options.renderer.addActor(actor);

  const resources = options.resources;
  const cacheKey = "surface-gpu:" + nextLayer++;
  const edges = options.segments;
  // Leave room for a full window after the largest u32 origin.
  if ((2 ** MAXIMUM_SHIFT + 1) * edges >= 2 ** 32)
    throw new RangeError("Too many surface segments for 32-bit patch offsets");
  const vertexData = patchVertexCount(edges);
  // Old and new draws coexist until presentation.
  const instanceSlots = options.capacity * 2;
  const maximumGeometrySlots = instanceSlots;
  const row = new ArrayBuffer(PATCH_RECORD_BYTES);
  const floats = new Float32Array(row);
  const words = new Uint32Array(row);
  const drawIndices = new Uint32Array(options.capacity);
  const releaseGeometry: number[] = [];
  const releaseInstances: number[] = [];
  const patches = new Map<SurfacePatch, CachedPatch>();
  const records = new Map<string, InstanceData>();
  let geometryCapacity = 0;
  let buffers: Buffers | undefined;
  let raster: RasterTexturePages | undefined;
  let entries: readonly SurfaceEntry[] = [];
  let requested: readonly SurfaceEntry[] = [];
  let selected = 0;
  let dropped = 0;
  let imageryLayer: readonly (readonly ImageryTile[])[] = [];
  let footprints: ReturnType<typeof prepareFootprints> = [];
  let packedFootprints: ReturnType<typeof prepareFootprints> | undefined;
  let clipLayout: SurfaceClipLayout | undefined;
  let clippingOrder: string[] = [];
  let presented: SurfacePresentation | null = null;
  let transitioning = false;
  let visibleEntries: readonly SurfaceEntry[] = [];
  const drawRanges = new WeakMap<
    SurfacePatch,
    Map<string, GroundHeightRange>
  >();
  const entryRange = ({ patch: surfacePatch, tile: mapTile }: SurfaceEntry) => {
    let byTile = drawRanges.get(surfacePatch);
    if (!byTile) drawRanges.set(surfacePatch, (byTile = new Map()));
    const key = tileKey(mapTile);
    let interval = byTile.get(key);
    if (!interval)
      byTile.set(key, (interval = windowHeightRange(surfacePatch, mapTile)));
    return interval;
  };
  let indexCount = 0;
  let bridges: ReturnType<typeof surfaceBridges> | undefined;
  const visibleCredits = new Set<Attribution>();
  let cameraForCull: FrameContext["camera"] | undefined;
  let previousEntries: readonly SurfaceEntry[] | undefined;

  const store = (device: GPUDevice, caption: string, size: number, usage = 0) =>
    device.createBuffer({
      size: Math.max(16, size),
      label: caption,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | usage,
    });
  const geometryBytes = () =>
    buffers
      ? buffers.positions.size +
        buffers.records.size +
        buffers.indices.size +
        buffers.clipping.size
      : 0;
  const projections = createProjectionDraws();
  const bytes = () =>
    geometryBytes() + (raster?.bytes() ?? 0) + projections.bytes();

  const release = () => {
    for (const item of patches.values()) item.cancel?.();
    patches.clear();
    records.clear();
    mapper.setDrawState(null);
    if (buffers) {
      buffers.positions.destroy();
      buffers.records.destroy();
      buffers.indices.destroy();
      buffers.clipping.destroy();
    }
    projections.release();
    raster?.dispose();
    raster = undefined;
    buffers = undefined;
    resources.cache.remove(cacheKey);
    releaseGeometry.length = 0;
    releaseInstances.length = 0;
    geometryCapacity = 0;
    indexCount = 0;
    bridges = undefined;
    visibleCredits.clear();
    presented = null;
    visibleEntries = [];
    clippingOrder = [];
    packedFootprints = undefined;
    clipLayout = undefined;
  };

  const allocate = (gpuDevice: GPUDevice) => {
    geometryCapacity = Math.min(
      STARTING_GEOMETRY_CAPACITY,
      maximumGeometrySlots,
    );
    buffers = {
      device: gpuDevice,
      positions: store(
        gpuDevice,
        "terrain vertex positions",
        geometryCapacity * vertexData * 16,
        GPUBufferUsage.COPY_SRC,
      ),
      records: store(
        gpuDevice,
        "terrain patch instances",
        instanceSlots * PATCH_RECORD_BYTES,
      ),
      indices: store(gpuDevice, "surface draw indices", drawIndices.byteLength),
      clipping: store(gpuDevice, "surface footprints", 16),
    };
    raster = createRasterPages(
      gpuDevice,
      resources,
      rasterOptions,
      options.member,
      options.onError,
    );
    for (let slot = geometryCapacity - 1; slot >= 0; slot -= 1)
      releaseGeometry.push(slot);
    for (let slotIndex = instanceSlots - 1; slotIndex >= 0; slotIndex -= 1)
      releaseInstances.push(slotIndex);
  };

  // Preserve resident grids with a device copy.
  const reserveGeometry = (required: number) => {
    if (!buffers || required <= geometryCapacity) return;
    let next = geometryCapacity;
    while (next < required) next *= 2;
    next = Math.min(next, maximumGeometrySlots);
    if (next <= geometryCapacity) return;
    const { device: gpuDevice } = buffers;
    const vertexPositions = store(
      gpuDevice,
      "terrain vertex positions",
      next * vertexData * 16,
      GPUBufferUsage.COPY_SRC,
    );
    const commandEncoder = gpuDevice.createCommandEncoder();
    commandEncoder.copyBufferToBuffer(
      buffers.positions,
      0,
      vertexPositions,
      0,
      buffers.positions.size,
    );
    gpuDevice.queue.submit([commandEncoder.finish()]);
    buffers.positions.destroy();
    buffers.positions = vertexPositions;
    for (let slot = next - 1; slot >= geometryCapacity; slot -= 1)
      releaseGeometry.push(slot);
    geometryCapacity = next;
  };

  const stage = (surfacePatch: SurfacePatch) => {
    if (patches.has(surfacePatch)) return;
    const slotIndex = releaseGeometry.pop();
    if (slotIndex === undefined) return;
    if (surfacePatch.segments !== edges)
      throw new RangeError(
        "Surface patches must use the layer's segment count",
      );
    const item: CachedPatch = { slot: slotIndex };
    const uploadData = () => {
      if (!buffers) return;
      item.cancel = undefined;
      item.upload = undefined;
      buffers.device.queue.writeBuffer(
        buffers.positions,
        slotIndex * vertexData * 16,
        surfacePatch.offsets as Float32Array<ArrayBuffer>,
      );
    };
    item.upload = uploadData;
    item.cancel = resources.uploads.enqueue({
      priority: () => 3,
      run: uploadData,
    });
    patches.set(surfacePatch, item);
  };

  const recordFor = (identifier: string) => {
    let record = records.get(identifier);
    if (!record) {
      record = { slot: releaseInstances.pop()!, fades: [] };
      records.set(identifier, record);
    }
    return record;
  };

  const uploadClips = (draw: readonly SurfaceEntry[]) => {
    if (
      packedFootprints === footprints &&
      (!footprints.length ||
        (clippingOrder.length === draw.length &&
          draw.every(
            ({ tile: mapTile }, i) => tileKey(mapTile) === clippingOrder[i],
          )))
    )
      return;
    packedFootprints = footprints;
    clippingOrder = footprints.length
      ? draw.map(({ tile: mapTile }) => tileKey(mapTile))
      : [];
    clipLayout = footprints.length
      ? layoutSurfaceClips(
          footprints,
          draw.map(({ tile: mapTile }) => mapTile),
        )
      : undefined;
    if (!buffers || !clipLayout?.records.length) return;
    if (clipLayout.records.byteLength > buffers.clipping.size) {
      buffers.clipping.destroy();
      buffers.clipping = store(
        buffers.device,
        "surface footprints",
        clipLayout.records.byteLength,
      );
    }
    buffers.device.queue.writeBuffer(
      buffers.clipping,
      0,
      clipLayout.records as Float32Array<ArrayBuffer>,
    );
  };

  const writeRow = (
    entry: SurfaceEntry,
    record: InstanceData,
    bridges: Uint32Array,
    frame: number,
    time: number,
  ) => {
    const pages = raster?.layers ?? [];
    const shape = patches.get(entry.patch)!.slot;
    const prior = record.entry;
    let dirty =
      prior?.patch !== entry.patch ||
      prior.tile.z !== entry.tile.z ||
      prior.tile.x !== entry.tile.x ||
      prior.tile.y !== entry.tile.y ||
      prior.bounds !== entry.bounds ||
      prior.skirt !== entry.skirt ||
      prior.colorA !== entry.colorA ||
      prior.colorB !== entry.colorB ||
      prior.split !== entry.split ||
      prior.checks !== entry.checks ||
      record.geometry !== shape ||
      (bridges !== record.bridges &&
        bridges.some((word, i) => record.bridges?.[i] !== word));
    let rasterTile: TileId | undefined;
    const bitmaps: (ImageryTile | undefined)[] = [];
    let fading = false;
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i]!;
      const nextValue = page.bind(entry.tile);
      let transition = record.fades[i];
      if (!transition) {
        record.fades[i] = transition = {
          current: nextValue,
          start: time - fadeSeconds,
        };
        dirty = true;
      }
      const hasCurrent = page.retain(transition.current, frame);
      if (nextValue && nextValue !== transition.current) {
        transition.previous = hasCurrent ? transition.current : undefined;
        transition.current = nextValue;
        transition.start = hasCurrent ? time : time - fadeSeconds;
        dirty = true;
      } else if (!hasCurrent && transition.current) {
        transition.current = undefined;
        dirty = true;
      }
      if (
        transition.previous &&
        (time >= transition.start + fadeSeconds ||
          !page.retain(transition.previous, frame))
      ) {
        transition.previous = undefined;
        dirty = true;
      }
      fading ||= !!transition.previous;
      page.retain(transition.current, frame);
      for (const attribution of transition.current?.image.attributions ?? [])
        visibleCredits.add(attribution);
      for (const attribution of transition.previous?.image.attributions ?? [])
        visibleCredits.add(attribution);
      bitmaps[i] = transition.current?.image;
      const tile = transition.current?.image.tile;
      if (tile && (rasterTile === undefined || tile.z > rasterTile.z))
        rasterTile = tile;
    }
    const interval = clipLayout?.ranges.get(tileKey(entry.tile));
    dirty ||=
      record.clip?.[0] !== interval?.[0] || record.clip?.[1] !== interval?.[1];
    record.bridges = bridges;
    if (dirty && buffers) {
      record.entry = entry;
      record.geometry = shape;
      words.set(bridges, 32 + MAX_RASTER_LAYERS * 12);
      record.clip = interval;
      const { tile: mapTile, patch: surfacePatch } = entry;
      const baseOrigin = surfacePatch.origin;
      for (let i = 0; i < 3; i += 1) {
        floats[i] = Math.fround(baseOrigin[i]!);
        floats[i + 4] = baseOrigin[i]! - floats[i]!;
      }
      floats.set(entry.colorA, 8);
      floats.set(entry.colorB, 12);
      floats[16] = entry.split;
      floats[17] = entry.checks;
      words[20] = shape * vertexData;
      words[21] = interval?.[0] ?? 0;
      words[22] = interval?.[1] ?? 0;
      const window = patchWindow(surfacePatch.tile, mapTile, edges);
      words[24] = window.x;
      words[25] = window.y;
      words[26] = window.shift;
      words[27] =
        (mapTile.y === 0 ? 1 : 0) | (mapTile.y === 2 ** mapTile.z - 1 ? 2 : 0);
      const up = entry.bounds.axes[2];
      for (let i = 0; i < 3; i += 1) floats[28 + i] = up[i]! * entry.skirt;
      floats[31] = 0;
      for (const [i, transition] of record.fades.entries()) {
        const baseValue = 32 + i * 12;
        floats.set(rasterTransform(mapTile, transition.previous), baseValue);
        floats.set(rasterTransform(mapTile, transition.current), baseValue + 4);
        floats[baseValue + 8] = transition.start;
      }
      buffers.device.queue.writeBuffer(
        buffers.records,
        record.slot * PATCH_RECORD_BYTES,
        row,
      );
    }
    if (fading) {
      transitioning = true;
      resources.invalidate();
    }
    return { rasterTile, images: bitmaps };
  };

  const probeGround = (x: number, y: number): GroundProbe | undefined => {
    if (!presented || !visibleEntries.length) return;
    const terrain = pickSurface(
      presented.camera,
      visibleEntries,
      x,
      y,
      clipLayout,
    );
    if (!terrain) return;
    const point = terrain.drawnPoint;
    const height = options.replacementHeight?.(point);
    return height === undefined
      ? { terrain }
      : { point, replacementHeight: height };
  };

  return {
    pass: "ground",
    groundBlend: {
      get opacity() {
        return mapper.getDrawState()?.instanceCount ? opacity : 0;
      },
      setExcluded(value) {
        excluded = value;
      },
    },
    setDisplay(mode, value) {
      if (!Number.isFinite(value) || value < 0 || value > 1)
        throw new RangeError("Surface opacity must be between 0 and 1");
      depth = mode;
      opacity = value;
    },
    setEntries(next, images = []) {
      entries = next;
      imageryLayer = images;
    },
    setClipFootprints(next) {
      footprints = prepareFootprints(next);
    },
    releaseImagery(mapLayer, payload) {
      raster?.layers[mapLayer]?.release(payload);
    },
    stats: () => ({
      selected,
      presented: presented?.entries.length ?? 0,
      dropped,
    }),
    presentedFrame: () => presented,
    transitioning: () => transitioning,
    attributions: () => [...visibleCredits],
    pick: (x, y) => probeGround(x, y)?.terrain,
    probeGround,
    heightAt(frame, point) {
      if (visibleEntries.length)
        return surfaceHeightAt(frame, point, visibleEntries, clipLayout);
    },
    groundHeightAt(lon, lat) {
      const x = (lon + Math.PI) / (2 * Math.PI);
      const tileY = Math.max(0, Math.min(1, latitudeToMercatorY(lat)));
      return finestHeight(visibleEntries, x, tileY).height;
    },
    groundHeightRange(west, south, eastward, northward) {
      const localX1 = (west + Math.PI) / (2 * Math.PI);
      const localX2 = (eastward + Math.PI) / (2 * Math.PI);
      const localY1 = Math.max(0, Math.min(1, latitudeToMercatorY(northward)));
      const localY2 = Math.max(0, Math.min(1, latitudeToMercatorY(south)));
      let lowerBound = Infinity;
      let upperBound = -Infinity;
      for (const entry of visibleEntries) {
        if (!intersectsTile(entry.tile, localX1, localY1, localX2, localY2))
          continue;
        const interval = entryRange(entry);
        lowerBound = Math.min(lowerBound, interval.minimum);
        upperBound = Math.max(upperBound, interval.maximum);
      }
      return lowerBound <= upperBound
        ? { minimum: lowerBound, maximum: upperBound }
        : undefined;
    },
    referenceHeightAt(frame, point) {
      const { longitude, latitude } = sceneToGeodetic(frame, point);
      const x = (longitude + Math.PI) / (2 * Math.PI);
      const y = Math.max(0, Math.min(1, latitudeToMercatorY(latitude)));
      let { height, zoom: zoomLevel } = finestHeight(visibleEntries, x, y);
      const resident = options.residentReferenceHeight?.(longitude, latitude);
      if (resident && resident.zoom > zoomLevel) height = resident.height;
      return options.referenceHeight?.(longitude, latitude, height) ?? height;
    },
    prepare(context) {
      const device = options.device();
      if (!device) {
        release();
        return;
      }
      if (buffers && buffers.device !== device) release();
      if (previousEntries !== entries || cameraForCull !== context.camera) {
        const planes = cullingPlanes(context.camera);
        const visible = entries.filter(({ bounds: extent }) =>
          boxIntersectsPlanes(extent, planes),
        );
        selected = visible.length;
        dropped = Math.max(0, selected - options.capacity);
        if (!dropped) requested = visible;
        previousEntries = entries;
        cameraForCull = context.camera;
      }
      if (!requested.length) return;
      // Allocate lazily so the first draw includes predecoded terrain.
      if (!buffers) allocate(device);
      const retainedEntries = [...visibleEntries, ...requested];
      const retainedPatches = new Set(
        retainedEntries.map(({ patch }) => patch),
      );
      const retainedIds = new Set(retainedEntries.map(({ id }) => id));
      for (const [surfacePatch, item] of patches) {
        if (retainedPatches.has(surfacePatch)) continue;
        item.cancel?.();
        patches.delete(surfacePatch);
        releaseGeometry.push(item.slot);
      }
      for (const [identifier, record] of records) {
        if (retainedIds.has(identifier)) continue;
        records.delete(identifier);
        releaseInstances.push(record.slot);
      }
      reserveGeometry(retainedPatches.size);
      for (const { patch: surfacePatch } of requested) stage(surfacePatch);
      if (raster?.layers.length) {
        const covered = new Set<string>();
        const tileSet = new Map<string, TileId>();
        for (const { tile } of retainedEntries) {
          tileSet.set(tileKey(tile), tile);
          for (let it: TileId | undefined = tile; it; it = tileParent(it)) {
            const key = tileKey(it);
            if (covered.has(key)) break;
            covered.add(key);
          }
        }
        const visibleAncestors = new Set<string>();
        for (const { tile: mapTile } of visibleEntries) {
          for (let it = tileParent(mapTile); it; it = tileParent(it)) {
            const key = tileKey(it);
            if (visibleAncestors.has(key)) break;
            visibleAncestors.add(key);
          }
        }
        // Pullbacks expose siblings as well as merged patches. Both need
        // cached imagery before the first wider frame reaches the screen.
        const priorDistance = presented?.camera.focusDistance;
        const pullingBack =
          priorDistance !== undefined &&
          (context.camera.focusDistance ?? 0) > priorDistance * 1.0001;
        const previousIds = pullingBack
          ? new Set(visibleEntries.map(({ id }) => id))
          : undefined;
        const replacing: TileId[] = [];
        const exposed = new Set<TileId>();
        for (const { id, tile } of requested) {
          if (visibleAncestors.has(tileKey(tile))) replacing.push(tile);
          else if (previousIds && !previousIds.has(id)) exposed.add(tile);
        }
        raster.layers.forEach((layer, index) =>
          layer.prepare(
            (imageryLayer[index] ?? []).filter(({ tile }) =>
              covered.has(tileKey(tile)),
            ),
            [...tileSet.values()],
            requested.map(({ tile: mapTile }) => mapTile),
            replacing,
            exposed,
          ),
        );
      }
    },
    commit(context) {
      transitioning = false;
      if (!buffers || !raster) return;
      if (!requested.length) {
        if (presented) mapper.setDrawState(null);
        presented = null;
        visibleEntries = [];
        bridges = undefined;
        visibleCredits.clear();
        return;
      }
      const { camera, frame, timestamp } = context;
      raster.submit();
      for (const layer of raster.layers) layer.commit();
      // New ground must cover gaps before the camera moves again.
      for (const { patch: surfacePatch } of requested) {
        const item = patches.get(surfacePatch);
        if (!item?.upload) continue;
        item.cancel?.();
        item.upload();
      }
      const pendingDraw = [...requested];
      uploadClips(pendingDraw);
      const time = timestamp / 1000;
      let indicesChanged = pendingDraw.length !== indexCount;
      visibleCredits.clear();
      pendingDraw.forEach((entry, i) => {
        const record = recordFor(entry.id);
        indicesChanged ||= drawIndices[i] !== record.slot;
        drawIndices[i] = record.slot;
      });
      if (
        !bridges ||
        indicesChanged ||
        pendingDraw.some((entry, i) => {
          const previous = visibleEntries[i];
          return (
            entry.patch !== previous?.patch ||
            entry.bounds !== previous.bounds ||
            entry.tile !== previous.tile
          );
        })
      )
        bridges = surfaceBridges(pendingDraw, drawIndices, edges);
      const { rows: links, bounds } = bridges;
      const visible = pendingDraw.map((entry, i) => {
        return {
          ...entry,
          ...writeRow(entry, records.get(entry.id)!, links[i]!, frame, time),
        };
      });
      for (const layer of raster.layers) layer.finish(frame);
      if (indicesChanged && pendingDraw.length)
        buffers.device.queue.writeBuffer(
          buffers.indices,
          0,
          drawIndices,
          0,
          pendingDraw.length,
        );
      indexCount = pendingDraw.length;
      visibleEntries = visible;
      presented = {
        ...context,
        entries: visible.map((entry, i) => ({ ...entry, bounds: bounds[i]! })),
      };
      const eyeHigh = camera.eye.map(Math.fround);
      const eyeLow = camera.eye.map((value, i) => value - eyeHigh[i]!);
      const rasterTextures = raster.layers.map((layer) => layer.textures());
      const images = options.projectedImages?.();
      const projected = images?.length
        ? projections.submit(
            buffers.device,
            images,
            visible.map(({ id: identifier, patch: surfacePatch }) => ({
              index: records.get(identifier)!.slot,
              origin: surfacePatch.origin,
            })),
          )
        : undefined;
      if (!projected) projections.release();
      mapper.setDrawState({
        projected,
        terrainCoverage: options.terrainCoverage,
        patches: buffers.records,
        positions: buffers.positions,
        clipping: buffers.clipping,
        indices: buffers.indices,
        instanceCount: pendingDraw.length,
        segments: edges,
        viewRotation: viewRotationMatrix(camera),
        rasterTextures,
        capMode: options.capMode ?? "flat",
        depth,
        visible: surfaceVisible,
        capColor: options.capColor ?? white,
        eyeHigh,
        eyeLow,
        time,
      });
      resources.cache.add(
        cacheKey,
        geometryBytes(),
        0,
        resources.frame,
        undefined,
        options.member,
      );
    },
    residentBytes: bytes,
    releaseGraphicsResources: release,
    dispose() {
      release();
      options.renderer.removeActor(actor);
      actor.delete();
      mapper.delete();
    },
  };
};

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
import type { RasterImage } from "../rasterImagery";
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

export type SurfaceEntry = {
  readonly id: string;
  readonly patch: SurfacePatch;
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

type PresentedSurfaceEntry = SurfaceEntry & { readonly rasterTile?: TileId };

export type SurfacePresentation = FrameContext & {
  readonly entries: readonly PresentedSurfaceEntry[];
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

export type SurfaceLayer = RenderLayer & {
  stats(): SurfaceLayerStats;
  setEntries(
    entries: readonly SurfaceEntry[],
    images?: readonly (readonly RasterImage[])[],
  ): void;
  setClipFootprints(footprints: readonly SurfaceFootprint[]): void;
  presentedFrame(): SurfacePresentation | null;
  transitioning(): boolean;
  attributions(): readonly Attribution[];
  pick(cssX: number, cssY: number): SurfaceHit | undefined;
  probeGround(cssX: number, cssY: number): GroundProbe | undefined;
  heightAt(frame: SceneFrame, point: Vec3): number | undefined;
  referenceHeightAt(frame: SceneFrame, point: Vec3): number | undefined;
};

type Fade = {
  previous?: RasterBinding;
  current?: RasterBinding;
  start: number;
};

type Resident = {
  readonly slot: number;
  readonly patch: SurfacePatch;
  readonly key: string;
  fades: Fade[];
  entry?: SurfaceEntry;
  clip?: readonly [number, number];
  cancel?: () => void;
  ready: boolean;
};

type Buffers = {
  readonly device: GPUDevice;
  readonly positions: GPUBuffer;
  readonly uvs: GPUBuffer;
  readonly records: GPUBuffer;
  readonly indices: GPUBuffer;
  clipping: GPUBuffer;
};

let nextLayer = 0;

export const createSurfaceLayer = (
  options: SurfaceLayerOptions,
): SurfaceLayer => {
  const rasterOptions = options.rasterLayers ?? [];
  if (rasterOptions.length > MAX_RASTER_LAYERS)
    throw new RangeError("Too many surface raster layers");
  const mapper = newSurfaceMapper();
  const actor = vtkActor.newInstance({ pickable: false, useBounds: false });
  actor.setMapper(mapper as never);
  options.renderer.addActor(actor);

  const resources = options.resources;
  const cacheKey = "surface-gpu:" + nextLayer++;
  const vertices = patchVertexCount(options.segments);
  const slots = options.capacity * 2;
  const row = new ArrayBuffer(PATCH_RECORD_BYTES);
  const floats = new Float32Array(row);
  const words = new Uint32Array(row);
  const drawIndices = new Uint32Array(options.capacity);
  const free: number[] = [];
  const resident = new Map<SurfacePatch, Resident>();
  const drawnByTile = new Map<string, Resident>();
  let buffers: Buffers | undefined;
  let raster: RasterTexturePages | undefined;
  let createBuffers: (() => void) | undefined;
  let entries: readonly SurfaceEntry[] = [];
  let requested: readonly SurfaceEntry[] = [];
  let selected = 0;
  let dropped = 0;
  let imagery: readonly (readonly RasterImage[])[] = [];
  let footprints: ReturnType<typeof prepareFootprints> = [];
  let packedFootprints: ReturnType<typeof prepareFootprints> | undefined;
  let clipLayout: SurfaceClipLayout | undefined;
  let clipOrder: SurfacePatch[] = [];
  let presented: SurfacePresentation | null = null;
  let transitioning = false;
  let drawnPatches: SurfacePatch[] = [];
  let indexCount = 0;
  const visibleCredits = new Set<Attribution>();
  let cameraForCull: FrameContext["camera"] | undefined;
  let previousEntries: readonly SurfaceEntry[] | undefined;

  const storage = (device: GPUDevice, label: string, size: number) =>
    device.createBuffer({
      size: Math.max(16, size),
      label,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  const geometryBytes = () =>
    buffers
      ? buffers.positions.size +
        buffers.uvs.size +
        buffers.records.size +
        buffers.indices.size +
        buffers.clipping.size
      : 0;
  const projections = createProjectionDraws();
  const bytes = () =>
    geometryBytes() + (raster?.bytes() ?? 0) + projections.bytes();

  const release = () => {
    createBuffers?.();
    createBuffers = undefined;
    for (const entry of resident.values()) entry.cancel?.();
    resident.clear();
    drawnByTile.clear();
    mapper.setDrawState(null);
    if (buffers) {
      buffers.positions.destroy();
      buffers.uvs.destroy();
      buffers.records.destroy();
      buffers.indices.destroy();
      buffers.clipping.destroy();
    }
    projections.release();
    raster?.dispose();
    raster = undefined;
    buffers = undefined;
    resources.cache.remove(cacheKey);
    free.length = 0;
    indexCount = 0;
    visibleCredits.clear();
    presented = null;
    drawnPatches = [];
    clipOrder = [];
    packedFootprints = undefined;
    clipLayout = undefined;
  };

  const stage = (entry: SurfaceEntry) => {
    if (resident.has(entry.patch)) return;
    const slot = free.pop();
    if (slot === undefined) return;
    const patch = entry.patch;
    if (patch.segments !== options.segments)
      throw new RangeError(
        "Surface patches must use the layer's segment count",
      );
    const item: Resident = {
      slot,
      patch,
      key: tileKey(patch.tile),
      fades: [],
      ready: false,
    };
    item.cancel = resources.uploads.enqueue({
      priority: () => 3,
      run() {
        if (!buffers) return;
        item.cancel = undefined;
        buffers.device.queue.writeBuffer(
          buffers.positions,
          slot * vertices * 16,
          patch.offsets as Float32Array<ArrayBuffer>,
        );
        buffers.device.queue.writeBuffer(
          buffers.uvs,
          slot * vertices * 8,
          patch.uvs as Float32Array<ArrayBuffer>,
        );
        item.ready = true;
      },
    });
    resident.set(patch, item);
  };

  const uploadClips = (draw: readonly SurfaceEntry[]) => {
    if (
      packedFootprints === footprints &&
      (!footprints.length ||
        (clipOrder.length === draw.length &&
          draw.every(({ patch }, i) => patch === clipOrder[i])))
    )
      return;
    packedFootprints = footprints;
    clipOrder = footprints.length ? draw.map(({ patch }) => patch) : [];
    clipLayout = footprints.length
      ? layoutSurfaceClips(
          footprints,
          clipOrder.map(({ tile }) => tile),
        )
      : undefined;
    if (!buffers || !clipLayout?.records.length) return;
    if (clipLayout.records.byteLength > buffers.clipping.size) {
      buffers.clipping.destroy();
      buffers.clipping = storage(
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
    item: Resident,
    frame: number,
    time: number,
  ) => {
    const pages = raster?.layers ?? [];
    let dirty =
      item.entry?.colorA !== entry.colorA ||
      item.entry?.colorB !== entry.colorB ||
      item.entry?.split !== entry.split ||
      item.entry?.checks !== entry.checks;
    let rasterTile: TileId | undefined;
    let fading = false;
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i]!;
      const next = page.bind(entry.patch.tile);
      let fade = item.fades[i];
      if (!fade) {
        item.fades[i] = fade = { current: next, start: time - fadeSeconds };
        dirty = true;
      }
      const hasCurrent = page.retain(fade.current, frame);
      if (next && next !== fade.current) {
        fade.previous = hasCurrent ? fade.current : undefined;
        fade.current = next;
        fade.start = hasCurrent ? time : time - fadeSeconds;
        dirty = true;
      } else if (!hasCurrent && fade.current) {
        fade.current = undefined;
        dirty = true;
      }
      if (
        fade.previous &&
        (time >= fade.start + fadeSeconds || !page.retain(fade.previous, frame))
      ) {
        fade.previous = undefined;
        dirty = true;
      }
      fading ||= !!fade.previous;
      page.retain(fade.current, frame);
      const currentCredit = fade.current?.image.attribution;
      const previousCredit = fade.previous?.image.attribution;
      if (currentCredit) visibleCredits.add(currentCredit);
      if (previousCredit) visibleCredits.add(previousCredit);
      const tile = fade.current?.image.tile;
      if (tile && (rasterTile === undefined || tile.z > rasterTile.z))
        rasterTile = tile;
    }
    const range = clipLayout?.ranges.get(tileKey(entry.patch.tile));
    dirty ||= item.clip?.[0] !== range?.[0] || item.clip?.[1] !== range?.[1];
    if (dirty && buffers) {
      item.entry = entry;
      item.clip = range;
      const origin = item.patch.origin;
      for (let i = 0; i < 3; i += 1) {
        floats[i] = Math.fround(origin[i]!);
        floats[i + 4] = origin[i]! - floats[i]!;
      }
      floats.set(entry.colorA, 8);
      floats.set(entry.colorB, 12);
      floats[16] = entry.split;
      floats[17] = entry.checks;
      words[20] = item.slot * vertices;
      words[21] = range?.[0] ?? 0;
      words[22] = range?.[1] ?? 0;
      for (const [i, fade] of item.fades.entries()) {
        const base = 24 + i * 12;
        floats.set(rasterTransform(item.patch.tile, fade.previous), base);
        floats.set(rasterTransform(item.patch.tile, fade.current), base + 4);
        floats[base + 8] = fade.start;
      }
      buffers.device.queue.writeBuffer(
        buffers.records,
        item.slot * PATCH_RECORD_BYTES,
        row,
      );
    }
    if (fading) {
      transitioning = true;
      resources.invalidate();
    }
    return rasterTile;
  };

  const probeGround = (x: number, y: number): GroundProbe | undefined => {
    if (!presented || !drawnPatches.length) return;
    const terrain = pickSurface(
      presented.camera,
      drawnPatches,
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
    setEntries(next, images = []) {
      entries = next;
      imagery = images;
    },
    setClipFootprints(next) {
      footprints = prepareFootprints(next);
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
      if (drawnPatches.length)
        return surfaceHeightAt(frame, point, drawnPatches, clipLayout);
    },
    referenceHeightAt(frame, point) {
      const { longitude, latitude } = sceneToGeodetic(frame, point);
      const x = (longitude + Math.PI) / (2 * Math.PI);
      const y = Math.max(0, Math.min(1, latitudeToMercatorY(latitude)));
      let height: number | undefined;
      let zoom = -1;
      for (const patch of drawnPatches) {
        if (patch.tile.z <= zoom) continue;
        const candidate = patchReferenceHeight(patch, x, y);
        if (candidate === undefined) continue;
        height = candidate;
        zoom = patch.tile.z;
      }
      const resident = options.residentReferenceHeight?.(longitude, latitude);
      if (resident && resident.zoom > zoom) height = resident.height;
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
        const visible = entries.filter(({ patch }) =>
          boxIntersectsPlanes(patch.bounds, planes),
        );
        selected = visible.length;
        dropped = Math.max(0, selected - options.capacity);
        if (!dropped) requested = visible;
        previousEntries = entries;
        cameraForCull = context.camera;
      }
      if (!requested.length) return;
      if (!buffers && !createBuffers) {
        createBuffers = resources.uploads.enqueue({
          priority: () => 4,
          run() {
            createBuffers = undefined;
            buffers = {
              device,
              positions: storage(
                device,
                "surface positions",
                slots * vertices * 16,
              ),
              uvs: storage(device, "surface uv", slots * vertices * 8),
              records: storage(
                device,
                "surface patches",
                slots * PATCH_RECORD_BYTES,
              ),
              indices: storage(
                device,
                "surface draw indices",
                drawIndices.byteLength,
              ),
              clipping: storage(device, "surface footprints", 16),
            };
            raster = createRasterPages(
              device,
              resources,
              rasterOptions,
              options.member,
              options.onError,
            );
            for (let slot = slots - 1; slot >= 0; slot -= 1) free.push(slot);
            resources.invalidate();
          },
        });
        return;
      }
      const keep = new Set<SurfacePatch>(drawnPatches);
      for (const { patch } of requested) keep.add(patch);
      for (const [patch, item] of resident) {
        if (keep.has(patch)) continue;
        item.cancel?.();
        resident.delete(patch);
        free.push(item.slot);
      }
      for (const entry of requested) stage(entry);
      if (raster?.layers.length) {
        const covered = new Set<string>();
        for (const patch of keep) {
          for (
            let tile: TileId | undefined = patch.tile;
            tile;
            tile = tileParent(tile)
          ) {
            const key = tileKey(tile);
            if (covered.has(key)) break;
            covered.add(key);
          }
        }
        const tiles = [...keep].map(({ tile }) => tile);
        raster.layers.forEach((layer, index) =>
          layer.prepare(
            (imagery[index] ?? []).filter(({ tile }) =>
              covered.has(tileKey(tile)),
            ),
            tiles,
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
        drawnPatches = [];
        visibleCredits.clear();
        return;
      }
      const { camera, frame, timestamp } = context;
      raster.submit();
      for (const layer of raster.layers) layer.commit();
      const ready = requested.every(({ patch }) => resident.get(patch)?.ready);
      const nextDraw = ready ? [...requested] : [...(presented?.entries ?? [])];
      uploadClips(nextDraw);
      const time = timestamp / 1000;
      let indicesChanged = nextDraw.length !== indexCount;
      visibleCredits.clear();
      const visible = nextDraw.map((entry, i) => {
        const item = resident.get(entry.patch)!;
        const prior = drawnByTile.get(item.key);
        if (!item.fades.length && prior && prior !== item)
          item.fades = prior.fades.map((fade) => ({ ...fade }));
        indicesChanged ||= drawIndices[i] !== item.slot;
        drawIndices[i] = item.slot;
        return { ...entry, rasterTile: writeRow(entry, item, frame, time) };
      });
      for (const layer of raster.layers) layer.finish(frame);
      if (indicesChanged) {
        drawnByTile.clear();
        for (const { patch } of nextDraw) {
          const item = resident.get(patch)!;
          drawnByTile.set(item.key, item);
        }
        if (nextDraw.length)
          buffers.device.queue.writeBuffer(
            buffers.indices,
            0,
            drawIndices,
            0,
            nextDraw.length,
          );
      }
      indexCount = nextDraw.length;
      drawnPatches = visible.map(({ patch }) => patch);
      presented = { ...context, entries: visible };
      const eyeHigh = camera.eye.map(Math.fround);
      const eyeLow = camera.eye.map((value, i) => value - eyeHigh[i]!);
      const rasterTextures = raster.layers.map((layer) => layer.textures());
      const images = options.projectedImages?.();
      const projected = images?.length
        ? projections.submit(
            buffers.device,
            images,
            visible.map(({ patch }) => ({
              index: resident.get(patch)!.slot,
              origin: patch.origin,
            })),
          )
        : undefined;
      if (!projected) projections.release();
      mapper.setDrawState({
        projected,
        terrainCoverage: options.terrainCoverage,
        patches: buffers.records,
        positions: buffers.positions,
        uvs: buffers.uvs,
        clipping: buffers.clipping,
        indices: buffers.indices,
        instanceCount: nextDraw.length,
        segments: options.segments,
        viewRotation: viewRotationMatrix(camera),
        rasterTextures,
        capMode: options.capMode ?? "flat",
        depth: options.depth ?? "occluding",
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

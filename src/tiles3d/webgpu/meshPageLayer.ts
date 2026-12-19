import { lookAt } from "../../core/sceneCamera";
import type { Bounds, Vec3 } from "../../core/geometry";
import type { SceneFrame } from "../../core/sceneFrame";
import type { FrameContext, RenderLayer } from "../../core/renderLayer";
import type { SceneCamera } from "../../core/sceneCamera";
import {
  occlusionFromPick,
  type MemberPickResult,
  type OcclusionResult,
} from "../../core/streamedMember";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import { cutFadeProgress } from "../../webgpu/cutFade";
import { createTileResidency } from "../../webgpu/pageResidency";
import {
  meshFootprintBounds,
  type MeshPagePrimitive,
  type MeshTilePages,
} from "../meshPageData";
import { pickSubmittedTriangles, type SubmittedMeshTile } from "../meshPicking";
import { createMeshTexturePages, meshTextureBytes } from "./meshTexturePages";
import {
  createProjectionDraws,
  type ProjectedViews,
} from "../../webgpu/projectedImages";
import type { createTerrainCoverage } from "../../webgpu/terrainCoverage";
import { createMeshTerrainCoverage } from "./meshTerrainCoverage";
import {
  newTileMeshActor,
  newTileMeshMapper,
  type UntexturedLighting,
} from "./tileMeshMapper";
import {
  createTileMeshStorage,
  VERTEX_STRIDE,
  type TileMeshRange,
  type TileMeshStorage,
} from "./tileMeshStorage";

export type MeshAppearance = {
  readonly opacity?: number;
  readonly textureBlend?: number;
  readonly untexturedLighting?: UntexturedLighting;
  readonly overlayOrder?: number;
};

type Options = {
  readonly device: () => GPUDevice | undefined;
  readonly resources: ResourcePipeline;
  readonly member: string;
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly appearance?: MeshAppearance;
  readonly projectedImages?: ProjectedViews;
  readonly terrainCoverage?: ReturnType<typeof createTerrainCoverage>;
  readonly terrainFrame?: SceneFrame;
  readonly onReady: () => void;
  readonly onError?: (error: unknown) => void;
};

export const meshTileBytes = (tile: MeshTilePages): number =>
  tile.primitives.reduce(
    (sum, { vertices, indices, material }) =>
      sum +
      vertices.byteLength +
      indices.byteLength +
      (material.baseColorTexture
        ? meshTextureBytes(material.baseColorTexture)
        : 0),
    0,
  );

let nextLayer = 0;

export const createMeshPageLayer = (options: Options) => {
  const { resources } = options;
  const mapper = newTileMeshMapper();
  const actor = newTileMeshActor({
    useBounds: false,
    pickable: false,
    visibility: false,
  });
  actor.setMapper(mapper);
  options.renderer.addActor(actor);
  let device: GPUDevice | undefined;
  let storage: TileMeshStorage | undefined;
  let images: ReturnType<typeof createMeshTexturePages> | undefined;
  let displayed: readonly MeshTilePages[] = [];
  let previous: readonly MeshTilePages[] = [];
  const visible = new Set<MeshTilePages>();
  const projectionDraws = createProjectionDraws();
  const entering = new Map<MeshTilePages, number>();
  const leaving = new Map<MeshTilePages, number>();
  let opacity = 1;

  const tileSet = createTileResidency<MeshTilePages, TileMeshRange, GPUDevice>({
    resources,
    prefix: "mesh:" + nextLayer++ + ":",
    id: (mapTile) => mapTile.id,
    member: () => options.member,
    onReady: () => options.onReady(),
    onError: (cause) => options.onError?.(cause),
    free(mapTile, { slots }) {
      slots.forEach((interval, itemIndex) => {
        storage?.release(interval);
        const texture =
          mapTile.primitives[itemIndex]?.material.baseColorTexture;
        if (texture) images?.release(texture);
      });
      visible.delete(mapTile);
      entering.delete(mapTile);
      leaving.delete(mapTile);
      return false;
    },
    upload(mapTile, record, resource) {
      if (!storage) {
        storage = createTileMeshStorage(resource);
        images = createMeshTexturePages(resource);
        mapper.setStorage(storage);
      }
      const meshPrimitive = mapTile.primitives[record.slots.length]!;
      const {
        vertices: vertexData,
        indices: indexData,
        material: surfaceMaterial,
      } = meshPrimitive;
      const interval = storage.allocate(
        vertexData.length / VERTEX_STRIDE,
        indexData.length,
      );
      record.slots.push(interval);
      if (surfaceMaterial.baseColorTexture) {
        interval.image = images!.acquire(surfaceMaterial.baseColorTexture);
        images!.submit();
      }
      storage.writeGeometry(interval, vertexData, indexData);
      row(mapTile, interval, meshPrimitive, 1);
      storage.setTranslucent(
        interval,
        opacity < 1 || surfaceMaterial.raw.alphaMode === "BLEND",
      );
      if (record.slots.length < mapTile.primitives.length) return "more";
      tileSet.charge(mapTile, record, meshTileBytes(mapTile));
      return "done";
    },
  });

  const unit = (value = 1) =>
    Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
  const setAppearance = ({
    opacity: alpha,
    textureBlend,
    untexturedLighting,
    overlayOrder = 0,
  }: MeshAppearance = {}) => {
    const translucent = opacity < 1;
    opacity = unit(alpha);
    mapper.setOpacity(opacity);
    mapper.setTextureBlend(unit(textureBlend));
    const length = untexturedLighting
      ? Math.hypot(...untexturedLighting.direction)
      : 0;
    mapper.setUntexturedLighting(
      untexturedLighting && length > 0 && Number.isFinite(length)
        ? {
            ambient: unit(untexturedLighting.ambient),
            diffuse: unit(untexturedLighting.diffuse),
            direction: untexturedLighting.direction.map(
              (value) => value / length,
            ),
          }
        : undefined,
    );
    mapper.setOverlayOrder(
      Number.isFinite(overlayOrder) ? Math.max(0, overlayOrder) : 0,
    );
    if (translucent !== opacity < 1) {
      for (const [mapTile, { slots }] of tileSet.records()) {
        slots.forEach((interval, i) => {
          storage?.setTranslucent(
            interval,
            opacity < 1 ||
              mapTile.primitives[i]!.material.raw.alphaMode === "BLEND",
          );
        });
      }
    }
    resources.invalidate();
  };
  if (options.appearance) setAppearance(options.appearance);
  const coverage =
    options.terrainCoverage && createMeshTerrainCoverage(() => storage);
  const opaqueGeometry = new WeakMap<MeshTilePages, SubmittedMeshTile>();
  const opaqueTile = (tile: MeshTilePages) => {
    let geometry = opaqueGeometry.get(tile);
    if (!geometry) {
      geometry = {
        ...tile.pick,
        // Packing preserves the primitive order in both arrays.
        primitives: tile.pick.primitives.filter(
          (_, i) => tile.primitives[i]!.material.raw.alphaMode !== "BLEND",
        ),
      };
      opaqueGeometry.set(tile, geometry);
    }
    return geometry;
  };
  const projectedSplats = new WeakMap<
    MeshTilePages,
    { bounds: Bounds } | undefined
  >();
  const terrainTiles = () =>
    opacity === 1
      ? Array.from(visible).flatMap((tile) => {
          if (!projectedSplats.has(tile)) {
            const extent = meshFootprintBounds(tile);
            projectedSplats.set(tile, extent && { bounds: extent });
          }
          const projectedFootprint = projectedSplats.get(tile);
          return projectedFootprint ? [projectedFootprint] : [];
        })
      : [];
  const opaqueTiles = () =>
    opacity === 1 ? Array.from(visible, opaqueTile) : [];
  const pickOpaque = (camera: SceneCamera, x: number, y: number) =>
    pickSubmittedTriangles(camera, x, y, opaqueTiles());
  const detachCoverage =
    coverage &&
    options.terrainCoverage?.add({
      frame: options.terrainFrame,
      draw: coverage.draw,
      getTiles: terrainTiles,
      top(point, { up, north, depth }) {
        const distance = depth / 2 + 1;
        const eye: Vec3 = [
          point[0] + up[0] * distance,
          point[1] + up[1] * distance,
          point[2] + up[2] * distance,
        ];
        const view = lookAt(eye, point, north, {
          viewportCssPx: [1, 1],
          orthographic: { parallelScale: 0.5, far: 2 * distance },
        });
        // The terrain footprint shader projects both faces, regardless of material.
        const result = pickSubmittedTriangles(
          view,
          0.5,
          0.5,
          opaqueTiles(),
          null,
          "both",
        );
        return result?.status === "hit" ? result.scenePoint : undefined;
      },
    });

  const reset = () => {
    actor.setVisibility(false);
    mapper.setStorage(null);
    mapper.setProjected(undefined);
    projectionDraws.release();
    coverage?.release();
    tileSet.release();
    storage?.dispose();
    images?.dispose();
    storage = undefined;
    images = undefined;
    previous = [];
  };

  const row = (
    tile: MeshTilePages,
    range: TileMeshRange,
    { material, vertexColors, origin }: MeshPagePrimitive,
    fade: number,
  ) => {
    const { raw, baseColorFactor } = material;
    storage!.row(range, {
      origin: origin ?? tile.origin,
      rgba: vertexColors
        ? [1, 1, 1, 1]
        : [
            baseColorFactor[0],
            baseColorFactor[1],
            baseColorFactor[2],
            raw.alphaMode === "OPAQUE" ? 1 : baseColorFactor[3],
          ],
      fade,
      image: range.image,
      alphaCutoff: raw.alphaMode === "MASK" ? raw.alphaCutoff : -1,
      unlit: raw.unlit,
      opaque: raw.alphaMode === "OPAQUE",
      doubleSided: raw.doubleSided,
    });
  };

  const applyFade = (tile: MeshTilePages, fade: number) => {
    const record = tileSet.record(tile);
    record?.slots.forEach((interval, i) =>
      row(tile, interval, tile.primitives[i]!, fade),
    );
  };

  return {
    pass: "opaque",
    setTiles(load: readonly MeshTilePages[], show: readonly MeshTilePages[]) {
      tileSet.setTiles(load, show);
      displayed = show;
    },
    refreshOrigins() {
      for (const [tile] of tileSet.records()) {
        opaqueGeometry.delete(tile);
        projectedSplats.delete(tile);
        applyFade(tile, 1);
      }
    },
    ready: tileSet.ready,
    retain: tileSet.retain,
    setAppearance,
    drawnTiles: () => (opacity > 0 ? [...visible] : []),
    terrainTiles,
    pickOpaque,
    opaqueMeshDepth: (camera: SceneCamera, x: number, y: number) =>
      occlusionFromPick(pickOpaque(camera, x, y)),
    prepare() {
      const handle = options.device();
      if (!handle) return;
      if (device && device !== handle) reset();
      device = handle;
      coverage?.warm(handle);
      tileSet.prepare(handle);
    },
    commit({ timestamp }: FrameContext) {
      if (!storage) return;
      if (previous !== displayed) {
        const previousTiles = new Set(previous);
        const nextTiles = new Set(displayed);
        const incoming = displayed.filter((tile) => !previousTiles.has(tile));
        const outgoing = previous.filter((tile) => !nextTiles.has(tile));
        const related = (a: MeshTilePages, b: MeshTilePages) =>
          a.id.startsWith(b.id + "/") || b.id.startsWith(a.id + "/");
        for (const tile of incoming) {
          const record = tileSet.record(tile);
          if (!record?.ready) continue;
          leaving.delete(tile);
          if (outgoing.some((old) => related(tile, old)))
            entering.set(tile, timestamp);
          else applyFade(tile, 1);
          record.slots.forEach(storage.show);
          visible.add(tile);
        }
        for (const tile of outgoing) {
          entering.delete(tile);
          if (incoming.some((next) => related(tile, next)))
            leaving.set(tile, timestamp);
          else {
            tileSet.record(tile)?.slots.forEach(storage.hide);
            visible.delete(tile);
          }
        }
        previous = displayed;
      }
      for (const [tile, start] of entering) {
        const amount = cutFadeProgress(start, timestamp);
        applyFade(tile, amount);
        if (amount >= 1) entering.delete(tile);
      }
      for (const [tile, start] of leaving) {
        const amount = cutFadeProgress(start, timestamp);
        if (amount < 1) applyFade(tile, amount - 1);
        else {
          tileSet.record(tile)?.slots.forEach(storage.hide);
          visible.delete(tile);
          leaving.delete(tile);
        }
      }
      for (const mapTile of visible) tileSet.retain(mapTile);
      if (entering.size || leaving.size) resources.invalidate();
      const active = options.projectedImages?.();
      const projected =
        active?.length && opacity > 0 && device
          ? projectionDraws.submit(
              device,
              active,
              [...visible].flatMap(
                (tile) =>
                  tileSet
                    .record(tile)
                    ?.slots.map(({ id: identifier }, tileIndex) => ({
                      index: identifier,
                      origin: tile.primitives[tileIndex]!.origin ?? tile.origin,
                    })) ?? [],
              ),
            )
          : undefined;
      if (!projected) projectionDraws.release();
      mapper.setProjected(projected);
      actor.setVisibility(opacity > 0 && visible.size > 0);
    },
    residentBytes: () =>
      (storage?.bytes() ?? 0) +
      (images?.bytes() ?? 0) +
      projectionDraws.bytes(),
    releaseGraphicsResources: reset,
    dispose() {
      detachCoverage?.();
      reset();
      options.renderer.removeActor(actor);
      actor.delete();
      mapper.delete();
    },
  } satisfies RenderLayer & {
    refreshOrigins(): void;
    setTiles(
      load: readonly MeshTilePages[],
      show: readonly MeshTilePages[],
    ): void;
    ready(tile: MeshTilePages): boolean;
    retain(tile: MeshTilePages): void;
    drawnTiles(): readonly MeshTilePages[];
    terrainTiles(): readonly { bounds: Bounds }[];
    pickOpaque(
      camera: SceneCamera,
      x: number,
      y: number,
    ): MemberPickResult | undefined;
    opaqueMeshDepth(
      camera: SceneCamera,
      x: number,
      y: number,
    ): OcclusionResult | undefined;
    setAppearance(appearance: MeshAppearance): void;
  };
};

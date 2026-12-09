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
import type { MeshPagePrimitive, MeshTilePages } from "../meshPageData";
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
  readonly device: () => GPUDevice | null;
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

type Tile = {
  readonly key: string;
  readonly ranges: TileMeshRange[];
  cancel?: () => void;
  ready: boolean;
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

const footprintBounds = (pick: SubmittedMeshTile): Bounds => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const { positions, origin = pick.origin } of pick.primitives) {
    for (let i = 0; i < positions.length; i += 3) {
      for (const axis of [0, 1, 2] as const) {
        const value = origin[axis] + positions[i + axis]!;
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
      }
    }
  }
  return { min, max };
};

let nextLayer = 0;

export const createMeshPageLayer = (options: Options) => {
  const { resources } = options;
  const prefix = "mesh:" + nextLayer++ + ":";
  const mapper = newTileMeshMapper();
  const actor = newTileMeshActor({
    useBounds: false,
    pickable: false,
    visibility: false,
  });
  actor.setMapper(mapper);
  options.renderer.addActor(actor);
  const tiles = new Map<MeshTilePages, Tile>();
  const failed = new WeakSet<MeshTilePages>();
  let device: GPUDevice | undefined;
  let storage: TileMeshStorage | undefined;
  let images: ReturnType<typeof createMeshTexturePages> | undefined;
  let serial = 0;
  let wanted = new Set<MeshTilePages>();
  let displayed: readonly MeshTilePages[] = [];
  let previous: readonly MeshTilePages[] = [];
  const visible = new Set<MeshTilePages>();
  const projectionDraws = createProjectionDraws();
  const entering = new Map<MeshTilePages, number>();
  const leaving = new Map<MeshTilePages, number>();
  let opacity = 1;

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
      for (const [tile, { ranges }] of tiles) {
        ranges.forEach((range, i) => {
          storage?.setTranslucent(
            range,
            opacity < 1 ||
              tile.primitives[i]!.material.raw.alphaMode === "BLEND",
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
  const footprints = new WeakMap<SubmittedMeshTile, { bounds: Bounds }>();
  const terrainTiles = () =>
    opacity === 1
      ? Array.from(visible).flatMap((tile) => {
          const geometry = opaqueTile(tile);
          if (!geometry.primitives.length) return [];
          let footprint = footprints.get(geometry);
          if (!footprint) {
            footprint = { bounds: footprintBounds(geometry) };
            footprints.set(geometry, footprint);
          }
          return [footprint];
        })
      : [];
  const pickOpaque = (camera: SceneCamera, x: number, y: number) =>
    pickSubmittedTriangles(
      camera,
      x,
      y,
      opacity === 1 ? Array.from(visible, opaqueTile) : [],
    );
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
        const result = pickOpaque(view, 0.5, 0.5);
        return result?.status === "hit" ? result.scenePoint : undefined;
      },
    });

  const drop = (tile: MeshTilePages, record: Tile) => {
    record.cancel?.();
    record.ranges.forEach((range, index) => {
      storage?.release(range);
      const texture = tile.primitives[index]?.material.baseColorTexture;
      if (texture) images?.release(texture);
    });
    visible.delete(tile);
    entering.delete(tile);
    leaving.delete(tile);
    tiles.delete(tile);
    resources.cache.remove(record.key);
  };

  const reset = () => {
    actor.setVisibility(false);
    mapper.setStorage(null);
    mapper.setProjected(undefined);
    projectionDraws.release();
    coverage?.release();
    for (const [tile, record] of tiles) drop(tile, record);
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

  const stage = (tile: MeshTilePages, handle: GPUDevice) => {
    const record: Tile = {
      key: prefix + tile.id + ":" + serial++,
      ranges: [],
      ready: false,
    };
    tiles.set(tile, record);
    const queue = () => {
      record.cancel = resources.uploads.enqueue({
        priority: () => (wanted.has(tile) ? 1 : -1),
        onError(error) {
          failed.add(tile);
          drop(tile, record);
          options.onError?.(error);
        },
        run() {
          if (!storage) {
            storage = createTileMeshStorage(handle);
            images = createMeshTexturePages(handle);
            mapper.setStorage(storage);
          }
          const primitive = tile.primitives[record.ranges.length]!;
          const { vertices, indices, material } = primitive;
          const range = storage.allocate(
            vertices.length / VERTEX_STRIDE,
            indices.length,
          );
          record.ranges.push(range);
          if (material.baseColorTexture) {
            range.image = images!.acquire(material.baseColorTexture);
            images!.submit();
          }
          storage.writeGeometry(range, vertices, indices);
          row(tile, range, primitive, 1);
          storage.setTranslucent(
            range,
            opacity < 1 || material.raw.alphaMode === "BLEND",
          );
          if (record.ranges.length < tile.primitives.length) {
            queue();
            return;
          }
          record.cancel = undefined;
          record.ready = true;
          resources.cache.add(
            record.key,
            meshTileBytes(tile),
            tile.depth,
            resources.frame,
            () => drop(tile, record),
            options.member,
          );
          options.onReady();
          resources.invalidate();
        },
      });
    };
    queue();
  };

  const applyFade = (tile: MeshTilePages, fade: number) => {
    const record = tiles.get(tile);
    record?.ranges.forEach((range, i) =>
      row(tile, range, tile.primitives[i]!, fade),
    );
  };

  return {
    pass: "opaque",
    setTiles(load: readonly MeshTilePages[], show: readonly MeshTilePages[]) {
      const next = new Set([...load, ...show]);
      for (const tile of wanted) {
        if (next.has(tile)) continue;
        const record = tiles.get(tile);
        if (record && !record.ready) drop(tile, record);
      }
      wanted = next;
      displayed = show;
    },
    ready: (tile: MeshTilePages) => tiles.get(tile)?.ready === true,
    retain(tile: MeshTilePages) {
      const record = tiles.get(tile);
      if (record?.ready) resources.cache.markUsed(record.key, resources.frame);
    },
    setAppearance,
    drawnTiles: () => (opacity > 0 ? [...visible] : []),
    terrainTiles,
    pickOpaque,
    opaqueMeshDepth: (camera: SceneCamera, x: number, y: number) =>
      occlusionFromPick(pickOpaque(camera, x, y)) ?? undefined,
    prepare() {
      const handle = options.device();
      if (!handle) return;
      if (device && device !== handle) reset();
      device = handle;
      for (const tile of wanted) {
        const record = tiles.get(tile);
        if (record) resources.cache.markUsed(record.key, resources.frame);
        else if (!failed.has(tile)) stage(tile, handle);
      }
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
          const record = tiles.get(tile);
          if (!record?.ready) continue;
          leaving.delete(tile);
          if (outgoing.some((old) => related(tile, old)))
            entering.set(tile, timestamp);
          else applyFade(tile, 1);
          record.ranges.forEach(storage.show);
          visible.add(tile);
        }
        for (const tile of outgoing) {
          entering.delete(tile);
          if (incoming.some((next) => related(tile, next)))
            leaving.set(tile, timestamp);
          else {
            tiles.get(tile)?.ranges.forEach(storage.hide);
            visible.delete(tile);
          }
        }
        previous = displayed;
      }
      for (const [tile, start] of entering) {
        const amount = Math.min(1, (timestamp - start) / 250);
        applyFade(tile, amount);
        if (amount >= 1) entering.delete(tile);
      }
      for (const [tile, start] of leaving) {
        const amount = Math.min(1, (timestamp - start) / 250);
        if (amount < 1) applyFade(tile, amount - 1);
        else {
          tiles.get(tile)?.ranges.forEach(storage.hide);
          visible.delete(tile);
          leaving.delete(tile);
        }
      }
      for (const tile of visible) {
        const record = tiles.get(tile);
        if (record) resources.cache.markUsed(record.key, resources.frame);
      }
      if (entering.size || leaving.size) resources.invalidate();
      const active = options.projectedImages?.();
      const projected =
        active?.length && opacity > 0 && device
          ? projectionDraws.submit(
              device,
              active,
              [...visible].flatMap(
                (tile) =>
                  tiles.get(tile)?.ranges.map(({ id }, index) => ({
                    index: id,
                    origin: tile.primitives[index]!.origin ?? tile.origin,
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
    ): MemberPickResult | null;
    opaqueMeshDepth(
      camera: SceneCamera,
      x: number,
      y: number,
    ): OcclusionResult | undefined;
    setAppearance(appearance: MeshAppearance): void;
  };
};

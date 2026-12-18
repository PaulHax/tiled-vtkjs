import { pickVertexFeature, type GeometryFeatureIds } from "../featureMetadata";
import type { PickedFeature } from "../../core/featureMetadata";
import { fallbackBudgets } from "../../core/deviceBudgets";
import { type SceneFrame } from "../../core/sceneFrame";
import type { SceneCamera } from "../../core/sceneCamera";
import { occlusionFromPick } from "../../core/streamedMember";
import { pickPointInTiles } from "../../core/pointPicking";
import { DEFAULT_POINT_DIAMETER_CSS_PX } from "../../core/pointTileData";
import {
  pointPageBytes,
  type PointPageDraw,
} from "../../webgpu/pointPageLayer";
import { registerPointSource } from "../../webgpu/sharedPointLayer";
import type { ProjectedViews } from "../../webgpu/projectedImages";
import type { SceneHost } from "../../webgpu/sceneHost";
import type {
  CompressedTextureFormat,
  DecodeWorkerPoolHandle,
} from "../decode";
import { pickSubmittedTriangles } from "../meshPicking";
import { splatTileCount, splatTileHarmonicDegree } from "../splatPageData";
import {
  createTilesetStream,
  type TilesetDrawSet,
  type TilesetPageTile,
  type TilesetStreamOptions,
} from "../selection/tilesetStream";
import {
  createMeshPageLayer,
  meshTileBytes,
  type MeshAppearance,
} from "./meshPageLayer";
import {
  SPLAT_RENDERER_PAGE_BYTES,
  splatHarmonicsPageBytes,
  type SplatQuality,
} from "./splatPageLayer";
import { registerSplatSource } from "./sharedSplatLayer";
import { createTilesetSelection } from "../selection/tilesetSelection";

const sceneSelections = new WeakMap<
  SceneHost,
  {
    readonly selection: ReturnType<typeof createTilesetSelection>;
    readonly budget: import("../../core/stream/selectionEngine").BudgetGroup;
  }
>();

const selectionFor = (host: SceneHost) => {
  let scene = sceneSelections.get(host);
  if (!scene) {
    scene = {
      selection: createTilesetSelection(),
      budget: {
        get maxCount() {
          return Math.min(
            host.budgets()?.budgets.splats ?? fallbackBudgets.splats,
            host.interactionLimits()?.maxSplats ?? Infinity,
          );
        },
        get maxTriangles() {
          return host.budgets()?.budgets.triangles ?? fallbackBudgets.triangles;
        },
      },
    };
    const engine = scene.selection.engine;
    host.onBudgets(engine.invalidate);
    sceneSelections.set(host, scene);
  }
  return scene;
};

export type PagedTilesetOptions = Pick<
  TilesetStreamOptions,
  | "endpoint"
  | "revision"
  | "pickMetadata"
  | "tilesetToScene"
  | "wasm"
  | "geometricErrorScale"
  | "fetchTileset"
  | "fetchContent"
  | "fetchSubtree"
  | "onError"
  | "allowedOrigins"
  | "restrictContentToRoot"
  | "requestRules"
  | "splatHarmonicDegree"
> & {
  readonly id: string;
  readonly active?: boolean;
  readonly maximumScreenSpaceErrorPx?: number;
  readonly meshAppearance?: MeshAppearance;
  readonly replacesTerrain?: boolean;
};

const meshPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ mesh }) => (mesh ? [mesh] : []));
const splatPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ splat }) => (splat ? [splat] : []));
const pointPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ points }) => points ?? []);

export type PagedTilesetStats = ReturnType<
  ReturnType<typeof addPagedTileset>["stats"]
>;

export const addPagedTileset = (
  host: SceneHost,
  options: PagedTilesetOptions &
    Pick<TilesetStreamOptions, "preparedRoot" | "requestProvider"> & {
      projectedImages?: ProjectedViews;
      terrainFrame?: SceneFrame;
    },
  workers: DecodeWorkerPoolHandle,
  splatQuality?: SplatQuality,
) => {
  let lastError: string | null = null;
  let errorCount = 0;
  const onError = (error: unknown) => {
    errorCount += 1;
    lastError = error instanceof Error ? error.message : String(error);
    options.onError?.(error);
  };
  const { selection, budget } = selectionFor(host);
  let errorTarget = options.maximumScreenSpaceErrorPx ?? 16;
  const mesh = createMeshPageLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    member: options.id,
    appearance: options.meshAppearance,
    projectedImages: options.projectedImages,
    terrainCoverage: options.replacesTerrain ? host.terrainCoverage : undefined,
    terrainFrame: options.terrainFrame,
    onReady: () => member.changed(),
    onError,
  });
  const splat = registerSplatSource(
    host,
    options.id,
    () => member.changed(),
    onError,
    splatQuality,
  );
  const detachSplatCoverage = options.replacesTerrain
    ? host.terrainCoverage.add({
        frame: options.terrainFrame,
        ...splat.terrainCoverage,
      })
    : undefined;
  let planned: TilesetDrawSet | undefined;
  let pointPlan: {
    readonly load: ReturnType<typeof pointPages>;
    readonly draw: readonly PointPageDraw[];
  };
  const points = registerPointSource(host, {
    drawSet() {
      const next = member.drawSet();
      if (next !== planned) {
        planned = next;
        pointPlan = {
          load: pointPages(next.wanted),
          draw: pointPages(next.displayed).map((tile) => ({
            tile,
            count: tile.data.pointCount,
            diameterCssPx: DEFAULT_POINT_DIAMETER_CSS_PX,
            worldSize: 0,
          })),
        };
      }
      return pointPlan;
    },
    onReady: () => member.changed(),
    onError,
  });
  const textureCapabilities = () => {
    const features = host.device()?.features;
    if (!features) return undefined;
    const compressedFormats: CompressedTextureFormat[] = [];
    if (features.has("texture-compression-astc"))
      compressedFormats.push("astc-4x4");
    if (features.has("texture-compression-bc")) compressedFormats.push("bc7");
    if (features.has("texture-compression-etc2"))
      compressedFormats.push("etc2-rgba8");
    return {
      capabilityKey: compressedFormats.join(",") || "webgpu-rgba",
      compressedFormats,
    };
  };
  const member = createTilesetStream({
    ...options,
    member: options.id,
    resources: host.resources,
    maximumErrorCssPx: errorTarget,
    textureCapabilities,
    selection,
    budget,
    maximumPoints: () =>
      host.budgets()?.budgets.points ?? fallbackBudgets.points,
    workers,
    onError,
    isReady: (tile) =>
      (!tile.mesh || mesh.ready(tile.mesh)) &&
      (!tile.splat || splat.ready(tile.splat)) &&
      (!tile.points || tile.points.every(points.ready)),
    rendererBytes: ({ mesh, splat, points }) =>
      (mesh ? meshTileBytes(mesh) : 0) +
      (splat
        ? splat.pages.length *
          (SPLAT_RENDERER_PAGE_BYTES +
            splatHarmonicsPageBytes(splatTileHarmonicDegree(splat)))
        : 0) +
      (points?.reduce(
        (bytes, tile) => bytes + pointPageBytes(tile.data.pointCount),
        0,
      ) ?? 0),
    retainContent({ mesh: meshTile, splat: splatTile, points: pointTiles }) {
      if (meshTile) mesh.retain(meshTile);
      if (splatTile) splat.retain(splatTile);
      pointTiles?.forEach(points.retain);
    },
    applyColors: splat.applyColors,
    splatCoverageCutoff: splat.coverageCutoff,
  });
  const layer = {
    ...mesh,
    releaseGraphicsResources() {
      mesh.releaseGraphicsResources();
      member.changed();
    },
    dispose() {
      mesh.dispose();
      detachSplatCoverage?.();
      splat.release();
      points.release();
    },
  };
  let latest: TilesetDrawSet = member.drawSet();
  const creditTiles = new WeakMap<object, TilesetPageTile>();
  const registration = host.addMember(
    member,
    layer,
    (drawSet) => {
      latest = drawSet;
      for (const tile of [...drawSet.wanted, ...drawSet.displayed]) {
        if (
          !tile.attributions?.length &&
          options.requestProvider !== "google-maps"
        )
          continue;
        if (tile.mesh) creditTiles.set(tile.mesh, tile);
        if (tile.splat) creditTiles.set(tile.splat, tile);
        for (const point of tile.points ?? []) creditTiles.set(point, tile);
      }
      mesh.setTiles(meshPages(drawSet.wanted), meshPages(drawSet.displayed));
      splat.setTiles(splatPages(drawSet.wanted), splatPages(drawSet.displayed));
    },
    { id: options.id, active: options.active },
  );
  const pickSurface = (
    camera: SceneCamera,
    x: number,
    y: number,
    opaqueOnly = false,
  ) => {
    const surface = opaqueOnly
      ? mesh.pickOpaque(camera, x, y)
      : pickSubmittedTriangles(
          camera,
          x,
          y,
          mesh.drawnTiles().map(({ pick }) => pick),
        );
    const gaussian = splat.pick(camera, x, y);
    return gaussian?.status === "hit" &&
      (surface?.status !== "hit" || gaussian.rayDepth < surface.rayDepth)
      ? gaussian
      : surface;
  };
  const pick = (camera: SceneCamera, x: number, y: number) => {
    const meshOrSplat = pickSurface(camera, x, y);
    const drawnPoints = points.presented();
    const visiblePoints = drawnPoints.map(({ tile, count }) => ({
      origin: tile.data.origin,
      positions: tile.data.positions,
      pointCount: count,
      sourcePointIndices: tile.data.sourcePointIndices,
      features: (tile.data as { features?: readonly GeometryFeatureIds[] })
        .features,
    }));
    let feature: PickedFeature | undefined;
    const support = options.pickMetadata
      ? (
          tile: import("../../core/pointPicking").PickTile & {
            features?: readonly GeometryFeatureIds[];
          },
          index: number,
        ) => {
          feature = pickVertexFeature(tile.features, index);
        }
      : undefined;
    const point = visiblePoints.length
      ? pickPointInTiles(camera, x, y, visiblePoints, support)
      : null;
    return point?.status === "hit" &&
      (meshOrSplat?.status !== "hit" || point.rayDepth < meshOrSplat.rayDepth)
      ? { ...point, ...(feature ? { feature } : {}) }
      : meshOrSplat;
  };

  const ignoredExtensions = () =>
    [
      ...new Set(
        latest.displayed.flatMap((tile) => tile.ignoredExtensions ?? []),
      ),
    ].sort();
  const drawnCredits = () => {
    const drawn = new Set<TilesetPageTile>();
    for (const geometry of [
      ...mesh.drawnTiles(),
      ...splat.drawnTiles(),
      ...points.presented().map(({ tile }) => tile),
    ]) {
      const tile = creditTiles.get(geometry);
      if (tile) drawn.add(tile);
    }
    return [...drawn];
  };
  return {
    ...registration,
    engine: member.engine,
    ignoredExtensions,
    attributionCredits: () =>
      options.requestProvider === "google-maps"
        ? []
        : drawnCredits().flatMap((tile) => tile.attributions ?? []),
    googleCredits() {
      if (options.requestProvider !== "google-maps") return;
      const drawn = drawnCredits();
      return drawn.length
        ? drawn.map((tile) => tile.copyright ?? [])
        : undefined;
    },
    /** Translate in scene-local metres without replacing the streamed content. */
    setVerticalOffset(meters: number) {
      if (!member.setVerticalOffset(meters)) return;
      mesh.refreshOrigins();
      splat.refreshOrigins();
      points.refreshOrigins();
    },
    sceneBounds: member.sceneBounds,
    setRequestRules: member.setRequestRules,
    setMeshAppearance: mesh.setAppearance,
    setScreenSpaceErrorPx(value: number) {
      member.setErrorTarget(value);
      errorTarget = value;
    },
    pick,
    replacementPick: options.replacesTerrain
      ? (camera: SceneCamera, x: number, y: number) =>
          pickSurface(camera, x, y, true)
      : undefined,
    /** Nearest depth-writing mesh surface, honoring supported MASK holes. */
    opaqueMeshDepth: mesh.opaqueMeshDepth,
    occlusionDepth: (camera: SceneCamera, x: number, y: number) =>
      occlusionFromPick(pick(camera, x, y)),
    stats() {
      const meshes = mesh.drawnTiles();
      const splats = splat.drawnTiles();
      const pointDraws = points.presented();
      const drawnTileIds = [
        ...new Set([
          ...[...meshes, ...splats].map(({ id }) => id),
          ...pointDraws.map(({ tile }) => tile.id ?? tile.key),
        ]),
      ];
      return {
        kind: "tiles3d" as const,
        maximumScreenSpaceErrorPx: errorTarget,
        selectedTiles: latest.displayed.length,
        requestedTiles: latest.wanted.length,
        selectionPasses: member.engine.stats.passes,
        sourceState: member.sceneBounds()
          ? "ready"
          : errorCount
            ? "failed"
            : "loading",
        pending: member.workInputs().work.operations,
        errorCount,
        lastError,
        ignoredExtensions: ignoredExtensions(),
        memoryLimited: member.memoryLimited(),
        renderer: {
          drawnTiles: drawnTileIds.length,
          drawnTileIds,
          drawnTriangles: meshes.reduce(
            (total, tile) =>
              total +
              tile.primitives.reduce(
                (count, primitive) => count + primitive.indices.length / 3,
                0,
              ),
            0,
          ),
          drawnSplats: splats.reduce(
            (total, mapTile) => total + splatTileCount(mapTile),
            0,
          ),
          drawnPoints: pointDraws.reduce(
            (total, { count }) => total + count,
            0,
          ),
          residentBytes: layer.residentBytes() + points.residentBytes(),
        },
      };
    },
  };
};

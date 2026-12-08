import type { SceneCamera } from "../../core/sceneCamera";
import { occlusionFromPick } from "../../core/streamedMember";
import type { SceneHost } from "../../webgpu/sceneHost";
import type {
  CompressedTextureFormat,
  DecodeWorkerPoolHandle,
} from "../decode";
import { pickSubmittedTriangles } from "../meshPicking";
import type { MeshTilePages } from "../meshPageData";
import { SPLAT_TUPLE_FLOATS, type SplatTilePages } from "../splatPageData";
import {
  createTilesetStream,
  type TilesetDrawSet,
  type TilesetPageTile,
  type TilesetStreamOptions,
} from "../selection/tilesetStream";
import { createMeshPageLayer, meshTileBytes } from "./meshPageLayer";
import { SPLAT_RENDERER_PAGE_BYTES, type SplatQuality } from "./splatPageLayer";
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
          return host.budgets()?.budgets.splats ?? 2_000_000;
        },
        get maxTriangles() {
          return host.budgets()?.budgets.triangles ?? 4_000_000;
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
> & {
  readonly id: string;
  readonly active?: boolean;
  readonly maximumScreenSpaceErrorPx?: number;
};

const meshPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ mesh }) => (mesh ? [mesh] : []));
const splatPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ splat }) => (splat ? [splat] : []));

export type PagedTilesetStats = ReturnType<
  ReturnType<typeof addPagedTileset>["stats"]
>;

export const addPagedTileset = (
  host: SceneHost,
  options: PagedTilesetOptions &
    Pick<TilesetStreamOptions, "preparedRoot" | "requestProvider">,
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
  const textureCapabilities = () => {
    const features = host.device()?.features;
    const compressedFormats: CompressedTextureFormat[] = [];
    if (features?.has("texture-compression-astc"))
      compressedFormats.push("astc-4x4");
    if (features?.has("texture-compression-bc")) compressedFormats.push("bc7");
    if (features?.has("texture-compression-etc2"))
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
    workers,
    onError,
    isReady: (tile) =>
      (!tile.mesh || mesh.ready(tile.mesh)) &&
      (!tile.splat || splat.ready(tile.splat)),
    rendererBytes: ({ mesh, splat }) =>
      (mesh ? meshTileBytes(mesh) : 0) +
      (splat ? splat.pages.length * SPLAT_RENDERER_PAGE_BYTES : 0),
    retainContent({ mesh: meshTile, splat: splatTile }) {
      if (meshTile) mesh.retain(meshTile);
      if (splatTile) splat.retain(splatTile);
    },
    applyColors: splat.applyColors,
  });
  const layer = {
    ...mesh,
    releaseGraphicsResources() {
      mesh.releaseGraphicsResources();
      member.changed();
    },
    dispose() {
      mesh.dispose();
      splat.release();
    },
  };
  let latest: TilesetDrawSet = member.drawSet();
  const creditTiles = options.requestProvider
    ? new WeakMap<MeshTilePages | SplatTilePages, TilesetPageTile>()
    : undefined;
  const registration = host.addMember(
    member,
    layer,
    (drawSet) => {
      latest = drawSet;
      if (creditTiles) {
        for (const tile of [...drawSet.wanted, ...drawSet.displayed]) {
          if (tile.mesh) creditTiles.set(tile.mesh, tile);
          if (tile.splat) creditTiles.set(tile.splat, tile);
        }
      }
      mesh.setTiles(meshPages(drawSet.wanted), meshPages(drawSet.displayed));
      splat.setTiles(splatPages(drawSet.wanted), splatPages(drawSet.displayed));
    },
    { id: options.id, active: options.active },
  );
  const pick = (camera: SceneCamera, x: number, y: number) => {
    const candidates = mesh.drawnTiles().map(({ pick }) => pick);
    const surface = pickSubmittedTriangles(camera, x, y, candidates);
    const gaussian = splat.pick(camera, x, y);
    return gaussian?.status === "hit" &&
      (surface?.status !== "hit" || gaussian.rayDepth < surface.rayDepth)
      ? gaussian
      : surface;
  };

  const ignoredExtensions = () =>
    [
      ...new Set(
        latest.displayed.flatMap((tile) => tile.ignoredExtensions ?? []),
      ),
    ].sort();
  return {
    ...registration,
    engine: member.engine,
    ignoredExtensions,
    googleCredits() {
      if (!creditTiles) return;
      const drawn = new Set<TilesetPageTile>();
      for (const geometry of [...mesh.drawnTiles(), ...splat.drawnTiles()]) {
        const tile = creditTiles.get(geometry);
        if (tile) drawn.add(tile);
      }
      return drawn.size
        ? [...drawn].map((tile) => tile.copyright ?? [])
        : undefined;
    },
    sceneBounds: member.sceneBounds,
    setRequestRules: member.setRequestRules,
    setScreenSpaceErrorPx(value: number) {
      member.setErrorTarget(value);
      errorTarget = value;
    },
    pick,
    occlusionDepth: (camera: SceneCamera, x: number, y: number) =>
      occlusionFromPick(pick(camera, x, y)),
    stats() {
      const meshes = mesh.drawnTiles();
      const splats = splat.drawnTiles();
      const drawnTileIds = [
        ...new Set([...meshes, ...splats].map(({ id }) => id)),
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
            (total, tile) =>
              total +
              tile.pages.reduce(
                (count, page) =>
                  count + page.tuples.length / SPLAT_TUPLE_FLOATS,
                0,
              ),
            0,
          ),
          residentBytes: layer.residentBytes(),
        },
      };
    },
  };
};

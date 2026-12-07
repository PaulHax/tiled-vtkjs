import type { RenderLayer } from "../../core/renderLayer";
import type { SceneCamera } from "../../core/sceneCamera";
import { occlusionFromPick } from "../../core/streamedMember";
import type { SceneHost } from "../../webgpu/sceneHost";
import type { DecodeWorkerPoolHandle } from "../decode";
import { pickSubmittedTriangles } from "../meshPicking";
import { SPLAT_TUPLE_FLOATS } from "../splatPageData";
import {
  createTilesetStream,
  type TilesetDrawSet,
  type TilesetPageTile,
} from "../selection/tilesetStream";
import type { Tiles3dMemberConfig } from "../memberTypes";
import { createMeshPageLayer } from "./meshPageLayer";
import { createSplatPageLayer } from "./splatPageLayer";

export type PagedTilesetOptions = Pick<
  Tiles3dMemberConfig,
  | "endpoint"
  | "revision"
  | "tilesetToScene"
  | "wasm"
  | "geometricErrorScale"
  | "maximumScreenSpaceErrorPx"
  | "fetchTileset"
  | "fetchContent"
  | "fetchSubtree"
  | "onError"
> & {
  readonly id: string;
  readonly active?: boolean;
};

const meshPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ mesh }) => (mesh ? [mesh] : []));
const splatPages = (tiles: readonly TilesetPageTile[]) =>
  tiles.flatMap(({ splat }) => (splat ? [splat] : []));

export const addPagedTileset = (
  host: SceneHost,
  options: PagedTilesetOptions,
  workers: DecodeWorkerPoolHandle,
) => {
  let lastError: string | null = null;
  let errorCount = 0;
  const onError = (error: unknown) => {
    errorCount += 1;
    lastError = error instanceof Error ? error.message : String(error);
    options.onError?.(error);
  };
  const maximumSplats = host.budgets()?.budgets.splats ?? 2_000_000;
  let errorTarget = options.maximumScreenSpaceErrorPx ?? 16;
  const mesh = createMeshPageLayer({
    renderer: host.renderer,
    device: host.device,
    resources: host.resources,
    onReady: () => member.changed(),
    onError,
  });
  const splat = createSplatPageLayer({
    renderer: host.renderer,
    device: host.webGpuDevice,
    resources: host.resources,
    maximumSplats,
    onReady: () => member.changed(),
    onError,
  });
  const member = createTilesetStream({
    ...options,
    resources: host.resources,
    maximumErrorCssPx: errorTarget,
    budget: { maxCount: maximumSplats },
    workers,
    onError,
    isReady: (tile) =>
      (!tile.mesh || mesh.ready(tile.mesh)) &&
      (!tile.splat || splat.ready(tile.splat)),
    applyColors: splat.applyColors,
  });
  const layer: RenderLayer = {
    pass: "opaque",
    prepare() {
      mesh.prepare();
      splat.prepare();
    },
    commit(context) {
      mesh.commit(context);
      splat.commit();
    },
    residentBytes: () => mesh.residentBytes() + splat.residentBytes(),
    releaseGraphicsResources() {
      mesh.releaseGraphicsResources();
      splat.releaseGraphicsResources();
      member.changed();
    },
    dispose() {
      mesh.dispose();
      splat.dispose();
    },
  };
  let latest: TilesetDrawSet = member.drawSet();
  const meshForPick = new WeakMap<
    NonNullable<TilesetPageTile["mesh"]>,
    NonNullable<TilesetPageTile["meshPick"]>
  >();
  const registration = host.addMember(
    member,
    layer,
    (drawSet) => {
      latest = drawSet;
      for (const tile of drawSet.wanted)
        if (tile.mesh && tile.meshPick)
          meshForPick.set(tile.mesh, tile.meshPick);
      mesh.setTiles(meshPages(drawSet.wanted), meshPages(drawSet.displayed));
      splat.setTiles(splatPages(drawSet.wanted), splatPages(drawSet.displayed));
    },
    { id: options.id, active: options.active },
  );
  const pick = (camera: SceneCamera, x: number, y: number) => {
    const candidates = mesh.drawnTiles().flatMap((page) => {
      const tile = meshForPick.get(page);
      return tile ? [tile] : [];
    });
    const surface = pickSubmittedTriangles(camera, x, y, candidates);
    const gaussian = splat.pick(camera, x, y);
    return gaussian?.status === "hit" &&
      (surface?.status !== "hit" || gaussian.rayDepth < surface.rayDepth)
      ? gaussian
      : surface;
  };

  return {
    ...registration,
    engine: member.engine,
    sceneBounds: member.sceneBounds,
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

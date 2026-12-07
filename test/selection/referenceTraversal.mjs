import { createTileCache } from "../../src/core/stream/tileCache";
import { volumeDistance } from "../../src/core/stream/tileVolume";
import { nodeIndex } from "./simulate";

const referenceRoot = new URL(
  "../reference-viewers/node_modules/3d-tiles-renderer/src/core/renderer/",
  import.meta.url,
);
const loadReference = (module) => import(new URL(module, referenceRoot).href);

export async function referenceTraversal() {
  const [{ runTraversal }, { unifiedPriorityCallback }, { LOADED, UNLOADED }] =
    await Promise.all([
      loadReference("tiles/traverseFunctions.js"),
      loadReference("tiles/TilesRendererBase.js"),
      loadReference("constants.js"),
    ]);
  return function createReferenceAlgorithm(setup, geometry) {
    const { tileset, errorTargetPx, cacheBytes, uploadFrames } = setup;
    const nodes = nodeIndex(tileset);
    const nodesById = new Map();
    const readyAt = new Map();
    const shown = new Set();
    const wanted = new Set();
    const cache = createTileCache({
      maxBytes: cacheBytes,
      onEvict(id) {
        readyAt.delete(id);
        shown.delete(id);
        nodesById.get(id).internal.loadingState = UNLOADED;
      },
    });
    let camera;
    let currentFrame = 0;
    let passes = 0;
    let visits = 0;
    const renderer = {
      frameCount: 0,
      errorTarget: errorTargetPx,
      maxDepth: -1,
      loadSiblings: true,
      loadAncestors: true,
      displayActiveTiles: false,
      stats: { active: 0, inFrustum: 0, used: 0, visible: 0 },
      ensureChildrenArePreprocessed() {},
      calculateTileViewErrorWithPlugin(tile, result) {
        visits++;
        result.inView = geometry.inFrustum(currentFrame, tile.id);
        result.error = geometry.sse(currentFrame, tile.id);
        result.distanceFromCamera = volumeDistance(
          nodes.get(tile.id).volume,
          camera.eye,
        );
      },
      markTileUsed(tile) {
        cache.markUsed(tile.id, currentFrame);
      },
      queueTileForDownload(tile) {
        if (!cache.has(tile.id)) wanted.add(tile);
      },
      invokeOnePlugin(callback) {
        callback({
          setTileVisible(tile, visible) {
            if (visible) shown.add(tile.id);
            else shown.delete(tile.id);
          },
        });
      },
    };
    const build = (source, parent, depth) => {
      const tile = {
        id: source.id,
        parent,
        geometricError: source.geometricError,
        refine: "REPLACE",
        traversal: {},
        internal: {
          renderer,
          depth,
          depthFromRenderedParent: 1,
          hasContent: source.contentUrl !== undefined,
          hasRenderableContent: source.contentUrl !== undefined,
          hasUnrenderableContent: false,
          loadingState: UNLOADED,
        },
      };
      tile.children = source.children.map((child) =>
        build(child, tile, depth + 1),
      );
      nodesById.set(tile.id, tile);
      return tile;
    };
    const root = build(tileset.root, null, 0);
    return {
      name: "3DTilesRendererJS",
      delivered(id, frame) {
        const tile = nodesById.get(id);
        cache.add(id, tileset.bytes.get(id) ?? 0, tile.internal.depth, frame);
        readyAt.set(id, frame + uploadFrames);
      },
      step(view, frame) {
        currentFrame = frame;
        camera = view;
        renderer.frameCount++;
        passes++;
        wanted.clear();
        renderer.stats = { active: 0, inFrustum: 0, used: 0, visible: 0 };
        for (const [id, at] of readyAt) {
          if (at > frame) continue;
          nodesById.get(id).internal.loadingState = LOADED;
          readyAt.delete(id);
        }
        runTraversal(root, renderer);
        cache.trim(frame);
      },
      drawn: () => shown,
      requests: () =>
        [...wanted]
          .sort((a, b) => -unifiedPriorityCallback(a, b))
          .map(({ id }) => id),
      counters: () => ({
        passes,
        visits,
        residentBytes: cache.bytes,
        gpuBytes: cache.bytes,
        decodedBytes: 0,
      }),
    };
  };
}

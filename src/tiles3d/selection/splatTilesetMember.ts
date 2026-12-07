import type { SceneCamera } from "../../core/sceneCamera";
import type { SceneStreamedMember } from "../../core/streamedMember";
import { TileResponseError } from "../../core/tileResponse";
import { loadStages, type LoadStage } from "../../core/stream/loadStages";
import { selectionRequestRank } from "../../core/stream/requestPriority";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import {
  compareWantedCoarseFirst,
  createSelectionEngine,
  type BudgetGroup,
  type SelectionEngine,
} from "../../core/stream/selectionEngine";
import { createTileData, type TileDemand } from "../../core/stream/tileData";
import type {
  DecodeTileRequest,
  DecodeWorkerPoolHandle,
} from "../decode/types";
import { SPLAT_TUPLE_FLOATS, type SplatTilePages } from "../splatPageData";
import { parseSubtree, type ParsedSubtree } from "../subtree";
import {
  parseTileset,
  type TilesetFetch,
  type TilesetSource,
} from "../tilesetSource";
import { implicitHierarchy, implicitTileId } from "../traversal";
import { createTilesetTreeBuilder, type TilesetTree } from "./tilesetTree";

export type SplatDrawSet = {
  readonly wanted: readonly SplatTilePages[];
  readonly displayed: readonly SplatTilePages[];
};

type Options = {
  readonly endpoint: string;
  readonly revision: string;
  readonly tilesetToScene: readonly number[];
  readonly workers: DecodeWorkerPoolHandle;
  readonly wasm?: DecodeTileRequest["wasm"];
  readonly maximumErrorCssPx?: number;
  readonly budget: BudgetGroup;
  readonly resources: ResourcePipeline;
  readonly isReady: (data: SplatTilePages) => boolean;
  readonly fetchTileset?: TilesetFetch;
  readonly fetchContent?: typeof fetch;
  readonly onError?: (error: unknown) => void;
};

const empty: SplatDrawSet = { wanted: [], displayed: [] };

export const createSplatTilesetMember = (
  options: Options,
): SceneStreamedMember<SplatDrawSet> & {
  readonly engine: SelectionEngine;
  changed(): void;
} => {
  const { resources } = options;
  const endpoint = options.endpoint.replace(/\/$/, "");
  const manifest = endpoint + "/tileset.json";
  const read = options.fetchContent ?? globalThis.fetch;
  const buildTree = createTilesetTreeBuilder();
  let scene: TilesetSource | undefined;
  let tree: TilesetTree | undefined;
  let unknownSubtrees: ReadonlyMap<
    string,
    { readonly id: string; readonly url: string }
  > = new Map();
  let camera: SceneCamera | undefined;
  let current = empty;
  let sourcePending = true;
  let active = true;
  let disposed = false;
  let progress = 0;

  const changed = () => {
    progress += 1;
    engine.invalidate();
    resources.invalidate();
  };
  const rebuild = () => {
    if (!scene) return;
    const { root } = scene;
    const hierarchy = root.implicitTiling
      ? implicitHierarchy(root, {
          revision: options.revision,
          configGeneration: 0,
          entries: [],
          subtreeById: new Map(
            [...subtreeRecords.values()].map(({ id, parsed }) => [id, parsed]),
          ),
        })
      : undefined;
    unknownSubtrees = hierarchy?.unknownRequestByTileId ?? new Map();
    tree = buildTree({
      root: hierarchy?.root ?? root,
      modelMatrix: options.tilesetToScene,
      count: (tile) => counts.get(tile.id) ?? 0,
      childrenPending: (tile) => unknownSubtrees.has(tile.id),
    });
    engine.setTrees([{ root: tree.root, budgetGroup: options.budget }]);
    changed();
  };

  const counts = new Map<string, number>();
  const engine = createSelectionEngine({
    trees: [],
    errorTargetPx: options.maximumErrorCssPx ?? 16,
    progressive: true,
    contentState({ key }) {
      const packed = contents.get(key);
      if (packed) return options.isReady(packed) ? "ready" : "loading";
      return contents.state(key);
    },
  });
  const contents = createTileData<SplatTilePages>({
    resources,
    byteLength: ({ pages }) =>
      pages.reduce((sum, { tuples }) => sum + tuples.byteLength, 0),
    change: rebuild,
    stage(key) {
      const tile = tree?.tileOf(key);
      const contentUrl = tile?.contentUrl;
      if (!tile || !contentUrl) throw new Error("Missing Gaussian tile " + key);
      return {
        lane: "network",
        url: contentUrl,
        async run(signal) {
          const response = await read(contentUrl, { signal });
          if (!response.ok)
            throw new TileResponseError("Gaussian tile", response.status);
          const content = await response.arrayBuffer();
          return {
            next: {
              lane: "decode",
              async run(signal) {
                const job = options.workers.decode({
                  content,
                  contentUrl,
                  revision: options.revision,
                  accumulatedTransform: Array.from(
                    tile.worldTransform,
                  ) as DecodeTileRequest["accumulatedTransform"],
                  tilesetToScene: Array.from(
                    options.tilesetToScene,
                  ) as DecodeTileRequest["tilesetToScene"],
                  textureCapabilities: {
                    capabilityKey: "webgpu-rgba",
                    compressedFormats: [],
                  },
                  gaussianColorSpaces: ["srgb_rec709_display"],
                  wasm: options.wasm,
                  prepareSplatPages: {
                    id: key,
                    depth:
                      tile.implicitAddress?.level ?? key.split("/").length - 1,
                    eye: camera?.eye ?? [0, 0, 0],
                  },
                });
                signal.addEventListener("abort", job.cancel, { once: true });
                try {
                  const result = await job.promise;
                  const packed = result.splatPages;
                  if (
                    !packed?.pages.length ||
                    result.primitives.some(({ kind }) => kind === "mesh")
                  )
                    throw new Error(
                      "The tileset contains content other than Gaussian splats",
                    );
                  counts.set(
                    key,
                    packed.pages.reduce(
                      (sum, page) =>
                        sum + page.tuples.length / SPLAT_TUPLE_FLOATS,
                      0,
                    ),
                  );
                  return { value: packed };
                } finally {
                  signal.removeEventListener("abort", job.cancel);
                }
              },
            },
          };
        },
      } satisfies LoadStage<SplatTilePages>;
    },
  });

  const subtreeRecords = createTileData<{
    id: string;
    parsed: ParsedSubtree;
    bytes: number;
  }>({
    resources,
    change: rebuild,
    byteLength: (record) => record.bytes,
    stage(key) {
      const request = unknownSubtrees.get(key)!;
      const descriptor = scene!.root.implicitTiling!;
      return {
        lane: "network",
        url: request.url,
        async run(signal) {
          const response = await read(request.url, { signal });
          if (!response.ok)
            throw new TileResponseError("Gaussian subtree", response.status);
          const buffer = await response.arrayBuffer();
          return {
            next: {
              lane: "decode",
              run() {
                return {
                  value: {
                    id: request.id,
                    parsed: parseSubtree(
                      buffer,
                      descriptor.subtreeLevels,
                      descriptor.metadataSchema,
                    ),
                    bytes: buffer.byteLength,
                  },
                };
              },
            },
          };
        },
      };
    },
  });
  const source = loadStages<TilesetSource>(
    resources.requests,
    {
      lane: "network",
      url: manifest,
      async run(signal) {
        const reader = options.fetchTileset ?? globalThis.fetch;
        const response = await reader(manifest, { signal });
        if (!response.ok)
          throw new TileResponseError("Gaussian tileset", response.status);
        const document = await response.json();
        return {
          next: {
            lane: "decode",
            run: () => ({ value: parseTileset(document, endpoint) }),
          },
        };
      },
    },
    () => 2,
  );
  void source.result.then(
    (value) => {
      if (disposed) return;
      scene = value;
      sourcePending = false;
      rebuild();
    },
    (error: unknown) => {
      if (disposed) return;
      sourcePending = false;
      options.onError?.(error);
      changed();
    },
  );

  return {
    engine,
    changed,
    setSceneCamera(next) {
      camera = next;
    },
    setActive(next) {
      active = next;
      if (!active) {
        current = empty;
        contents.update(new Map());
        subtreeRecords.update(new Map());
      }
      changed();
    },
    prepareFrame() {
      if (!active || disposed || !camera || !tree) return;
      const updated = engine.update(camera, resources.frame);
      for (let index = 0; index < engine.used.size; index += 1) {
        const entry = engine.used.get(index);
        contents.use(entry.key);
        const tile = tree.tileOf(entry.key);
        for (
          let level = tile?.implicitAddress?.level ?? 0;
          level >= 0;
          level -= 1
        ) {
          const address = tile?.implicitAddress;
          if (
            !address ||
            !scene?.root.implicitTiling ||
            level % scene.root.implicitTiling.subtreeLevels !== 0
          )
            continue;
          const divisor = 2 ** (address.level - level);
          const x = Math.floor(address.x / divisor);
          const y = Math.floor(address.y / divisor);
          subtreeRecords.use(implicitTileId({ level, x, y }));
        }
      }
      if (!updated) return;
      const subtreeDemand = new Map<string, TileDemand>();
      for (let index = 0; index < engine.pendingChildren.size; index += 1) {
        const { key, depth } = engine.pendingChildren.get(index);
        subtreeDemand.set(key, { depth, priority: 2 });
      }
      subtreeRecords.update(subtreeDemand);

      const tileDemand = new Map<string, TileDemand>();
      const wanted: SplatTilePages[] = [];
      const ordered = Array.from({ length: engine.wanted.size }, (_, index) =>
        engine.wanted.get(index),
      );
      ordered.sort(compareWantedCoarseFirst);
      for (const [order, entry] of ordered.entries()) {
        const data = contents.get(entry.key);
        if (data) wanted.push(data);
        else {
          const rank = selectionRequestRank(
            entry,
            order,
            (key) => contents.state(key) === "ready",
          );
          if (rank >= 0)
            tileDemand.set(entry.key, { depth: entry.depth, priority: rank });
        }
      }
      contents.update(tileDemand);
      const displayed: SplatTilePages[] = [];
      for (let index = 0; index < engine.displayed.size; index += 1) {
        const entry = engine.displayed.get(index);
        const data = contents.get(entry.key);
        if (entry.inFrustum && data) displayed.push(data);
      }
      current = { wanted, displayed };
    },
    drawSet: () => current,
    beginInteraction() {},
    endInteraction() {},
    applyAllocation() {},
    workInputs() {
      return {
        residentBytes: 0,
        physicalTileOperations: contents.pending,
        physicalHierarchyOperations:
          Number(sourcePending) + subtreeRecords.pending,
        work: {
          operations:
            Number(sourcePending) + subtreeRecords.pending + contents.pending,
          progressSerial: progress,
        },
      };
    },
    dispose() {
      disposed = true;
      source.cancel();
      contents.dispose();
      subtreeRecords.dispose();
      current = empty;
    },
  };
};

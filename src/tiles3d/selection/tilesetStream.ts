import { volumeCorners } from "../../core/stream/tileVolume";
import type { Vec3, Bounds } from "../../core/geometry";
import type { SceneCamera } from "../../core/sceneCamera";
import type { SceneStreamedMember } from "../../core/streamedMember";
import { TileResponseError } from "../../core/tileResponse";
import { loadStages, type LoadStage } from "../../core/stream/loadStages";
import type { RequestTicket } from "../../core/stream/requestQueue";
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
  TextureCapabilities,
} from "../decode/types";
import {
  SPLAT_TUPLE_FLOATS,
  type SplatColorUpdate,
  type SplatTilePages,
} from "../splatPageData";
import type { MeshTilePages } from "../meshPageData";
import type { SubmittedMeshTile } from "../meshPicking";
import type { GeometricErrorScale } from "../memberTypes";
import type { ContentQueueFetch } from "../contentQueue";
import { parseSubtree, type ParsedSubtree } from "../subtree";
import {
  parseTileset,
  type TilesetFetch,
  type TilesetSource,
} from "../tilesetSource";
import { implicitHierarchy, implicitTileId } from "./implicitTileset";
import { createTilesetTreeBuilder, type TilesetTree } from "./tilesetTree";

export type TilesetPageTile = {
  readonly mesh?: MeshTilePages;
  readonly meshPick?: SubmittedMeshTile;
  readonly splat?: SplatTilePages;
  readonly bytes: number;
};

export type TilesetDrawSet = {
  readonly wanted: readonly TilesetPageTile[];
  readonly displayed: readonly TilesetPageTile[];
};

type Options = {
  readonly endpoint: string;
  readonly revision: string;
  readonly tilesetToScene: readonly number[];
  readonly workers: DecodeWorkerPoolHandle;
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly textureCapabilities?: () => TextureCapabilities;
  readonly wasm?: DecodeTileRequest["wasm"];
  readonly maximumErrorCssPx?: number;
  readonly budget: BudgetGroup;
  readonly resources: ResourcePipeline;
  readonly isReady: (data: TilesetPageTile) => boolean;
  readonly applyColors?: (
    data: SplatTilePages,
    updates: readonly SplatColorUpdate[],
  ) => void;
  readonly fetchTileset?: TilesetFetch;
  readonly fetchContent?: ContentQueueFetch;
  readonly fetchSubtree?: ContentQueueFetch;
  readonly onError?: (error: unknown) => void;
};

const empty: TilesetDrawSet = { wanted: [], displayed: [] };
const sameEye = (a: Vec3 | undefined, b: Vec3) =>
  !!a && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

export const createTilesetStream = (
  options: Options,
): SceneStreamedMember<TilesetDrawSet> & {
  readonly engine: SelectionEngine;
  changed(): void;
  setErrorTarget(value: number): void;
  sceneBounds(): Bounds | undefined;
} => {
  const { resources } = options;
  const endpoint = options.endpoint.replace(/\/$/, "");
  const absoluteEndpoint = new URL(
    endpoint,
    globalThis.location?.href ?? "http://localhost/",
  ).href;
  const manifest = endpoint + "/tileset.json";
  const read = options.fetchContent ?? globalThis.fetch;
  const readSubtree = options.fetchSubtree ?? globalThis.fetch;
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
  let moving = false;
  let lastEye: Vec3 | undefined;
  let relighting: RequestTicket<readonly SplatColorUpdate[]> | undefined;
  const coloredFrom = new WeakMap<SplatTilePages, Vec3>();

  const changed = () => {
    progress += 1;
    engine.invalidate();
    resources.invalidate();
  };
  const rebuild = () => {
    if (!scene) return;
    const { root } = scene;
    const hierarchy = root.implicitTiling
      ? implicitHierarchy(
          root,
          new Map(
            [...subtreeRecords.values()].map(({ id, parsed }) => [id, parsed]),
          ),
        )
      : undefined;
    unknownSubtrees = hierarchy?.unknownRequestByTileId ?? new Map();
    tree = buildTree({
      root: hierarchy?.root ?? root,
      modelMatrix: options.tilesetToScene,
      geometricErrorScale: options.geometricErrorScale,
      count: (tile) => counts.get(tile.id) ?? 0,
      childrenPending: (tile) => unknownSubtrees.has(tile.id),
    });
    engine.setTrees([
      {
        root: tree.root,
        errorTargetPx: errorTarget,
        budgetGroup: options.budget,
      },
    ]);
    changed();
  };

  let errorTarget = options.maximumErrorCssPx ?? 16;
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
  const contents = createTileData<TilesetPageTile>({
    resources,
    byteLength: ({ bytes }) => bytes,
    onError: options.onError,
    change: changed,
    stage(key) {
      const tile = tree?.tileOf(key);
      const contentUrl = tile?.contentUrl;
      if (!tile || !contentUrl) throw new Error("Missing 3D tile " + key);
      return {
        lane: "network",
        url: contentUrl,
        async run(signal) {
          const response = await read(contentUrl, { signal });
          if (!response.ok)
            throw new TileResponseError("3D tile", response.status);
          const content = await response.arrayBuffer();
          return {
            next: {
              lane: "decode",
              canStart: () => options.workers.hasCapacity?.() ?? true,
              async run(signal) {
                const depth =
                  tile.implicitAddress?.level ?? key.split("/").length - 1;
                const job = options.workers.decode({
                  content,
                  contentUrl: new URL(contentUrl, absoluteEndpoint).href,
                  dependencyRootUrl: absoluteEndpoint,
                  revision: options.revision,
                  accumulatedTransform: Array.from(
                    tile.worldTransform,
                  ) as DecodeTileRequest["accumulatedTransform"],
                  tilesetToScene: Array.from(
                    options.tilesetToScene,
                  ) as DecodeTileRequest["tilesetToScene"],
                  textureCapabilities: options.textureCapabilities?.() ?? {
                    capabilityKey: "webgpu-rgba",
                    compressedFormats: [],
                  },
                  gaussianColorSpaces: ["srgb_rec709_display"],
                  wasm: options.wasm,
                  prepareMeshPages: { id: key, depth },
                  prepareSplatPages: {
                    id: key,
                    depth,
                    eye: camera?.eye ?? [0, 0, 0],
                  },
                });
                signal.addEventListener("abort", job.cancel, { once: true });
                try {
                  const result = await job.promise;
                  const splat = result.splatPages?.pages.length
                    ? result.splatPages
                    : undefined;
                  const mesh = result.meshPages;
                  const meshes = result.primitives.filter(
                    (primitive) => primitive.kind === "mesh",
                  );
                  if (!splat && !mesh)
                    throw new Error("Tile contains no supported geometry");
                  counts.set(
                    key,
                    splat?.pages.reduce(
                      (sum, page) =>
                        sum + page.tuples.length / SPLAT_TUPLE_FLOATS,
                      0,
                    ) ?? 0,
                  );
                  const meshPick = mesh && {
                    id: key,
                    origin: mesh.origin,
                    primitives: meshes.map(
                      ({ positions, indices, uvs, material, colors }) => {
                        if (material.raw.alphaMode !== "MASK")
                          return { positions, indices, uvs };
                        const source = material.baseColorTexture;
                        const mask = {
                          cutoff: material.raw.alphaCutoff,
                          factorAlpha: material.baseColorFactor[3],
                          vertexColors: colors,
                        };
                        if (source?.kind === "compressed")
                          return {
                            positions,
                            indices,
                            uvs,
                            alphaMask: { ...mask, kind: "unknown" as const },
                          };
                        const texture = source && {
                          width: source.width,
                          height: source.height,
                          sampler: source.sampler,
                          alpha: Uint8Array.from(
                            { length: source.width * source.height },
                            (_, i) => source.rgba[i * 4 + 3]!,
                          ),
                        };
                        return {
                          positions,
                          indices,
                          uvs,
                          alphaMask: {
                            ...mask,
                            kind: "known" as const,
                            texture,
                          },
                        };
                      },
                    ),
                  };
                  return {
                    value: {
                      mesh,
                      meshPick,
                      splat,
                      bytes:
                        result.byteEstimate.geometry +
                        result.byteEstimate.textures,
                    },
                  };
                } finally {
                  signal.removeEventListener("abort", job.cancel);
                }
              },
            },
          };
        },
      } satisfies LoadStage<TilesetPageTile>;
    },
  });

  const subtreeRecords = createTileData<{
    id: string;
    parsed: ParsedSubtree;
    bytes: number;
  }>({
    resources,
    change: rebuild,
    onError: options.onError,
    byteLength: (record) => record.bytes,
    stage(key) {
      const request = unknownSubtrees.get(key)!;
      const descriptor = scene!.root.implicitTiling!;
      return {
        lane: "network",
        url: request.url,
        async run(signal) {
          const response = await readSubtree(request.url, { signal });
          if (!response.ok)
            throw new TileResponseError("3D Tiles subtree", response.status);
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
          throw new TileResponseError("3D tileset", response.status);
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

  const updateColors = (eye: Vec3) => {
    if (!options.applyColors || moving || relighting) return;
    if (!sameEye(lastEye, eye)) {
      lastEye = eye;
      if (
        current.displayed.some(({ splat }) => splat?.appearance.sources.length)
      )
        resources.invalidate();
      return;
    }
    const tile = current.displayed.find(
      ({ splat }) =>
        splat?.appearance.sources.length &&
        !sameEye(coloredFrom.get(splat) ?? splat.appearance.eye, eye),
    )?.splat;
    if (!tile) return;
    const ticket = resources.requests.enqueue({
      lane: "decode",
      priority: () => (active ? 0 : -1),
      canStart: () => options.workers.hasCapacity?.() ?? true,
      async run(signal) {
        const job = options.workers.decode({
          content: new ArrayBuffer(0),
          contentUrl: manifest,
          revision: options.revision,
          accumulatedTransform: Array.from(
            options.tilesetToScene,
          ) as DecodeTileRequest["accumulatedTransform"],
          tilesetToScene: Array.from(
            options.tilesetToScene,
          ) as DecodeTileRequest["tilesetToScene"],
          textureCapabilities: {
            capabilityKey: "webgpu-rgba",
            compressedFormats: [],
          },
          relightSplatPages: { eye, sources: tile.appearance.sources },
        });
        signal.addEventListener("abort", job.cancel, { once: true });
        try {
          return (await job.promise).splatColors ?? [];
        } finally {
          signal.removeEventListener("abort", job.cancel);
        }
      },
    });
    relighting = ticket;
    void ticket.result.then(
      (colors) => {
        relighting = undefined;
        if (disposed) return;
        if (current.displayed.some(({ splat }) => splat === tile)) {
          coloredFrom.set(tile, eye);
          options.applyColors?.(tile, colors);
        }
        resources.invalidate();
      },
      (error: unknown) => {
        relighting = undefined;
        if (disposed) return;
        if (!(error instanceof Error) || error.name !== "AbortError") {
          coloredFrom.set(tile, eye);
          options.onError?.(error);
        }
        resources.invalidate();
      },
    );
  };

  return {
    engine,
    changed,
    setErrorTarget(value) {
      if (!Number.isFinite(value) || value <= 0)
        throw new RangeError("Tile screen-space error must be positive");
      errorTarget = value;
      if (tree)
        engine.setTrees([
          {
            root: tree.root,
            errorTargetPx: errorTarget,
            budgetGroup: options.budget,
          },
        ]);
      changed();
    },
    sceneBounds() {
      if (!tree) return;
      const corners = volumeCorners(tree.root.volume, new Float64Array(24));
      const min: [number, number, number] = [Infinity, Infinity, Infinity];
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < corners.length; i += 1) {
        const axis = i % 3;
        min[axis] = Math.min(min[axis]!, corners[i]!);
        max[axis] = Math.max(max[axis]!, corners[i]!);
      }
      return { min, max };
    },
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
    beginInteraction() {
      moving = true;
    },
    endInteraction() {
      moving = false;
      resources.invalidate();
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
      if (!updated) {
        updateColors(camera.eye);
        return;
      }
      const subtreeDemand = new Map<string, TileDemand>();
      for (let index = 0; index < engine.pendingChildren.size; index += 1) {
        const { key, depth } = engine.pendingChildren.get(index);
        subtreeDemand.set(key, { depth, priority: 2 });
      }
      subtreeRecords.update(subtreeDemand);

      const tileDemand = new Map<string, TileDemand>();
      const wanted: TilesetPageTile[] = [];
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
      const displayed: TilesetPageTile[] = [];
      for (let index = 0; index < engine.displayed.size; index += 1) {
        const entry = engine.displayed.get(index);
        const data = contents.get(entry.key);
        if (entry.inFrustum && data) displayed.push(data);
      }
      current = { wanted, displayed };
      updateColors(camera.eye);
    },
    drawSet: () => current,
    applyAllocation() {},
    workInputs() {
      return {
        residentBytes: 0,
        physicalTileOperations: contents.pending,
        physicalHierarchyOperations:
          Number(sourcePending) + subtreeRecords.pending,
        work: {
          operations:
            Number(sourcePending) +
            subtreeRecords.pending +
            contents.pending +
            Number(Boolean(relighting)),
          progressSerial: progress,
        },
      };
    },
    dispose() {
      disposed = true;
      source.cancel();
      relighting?.cancel();
      contents.dispose();
      subtreeRecords.dispose();
      current = empty;
    },
  };
};

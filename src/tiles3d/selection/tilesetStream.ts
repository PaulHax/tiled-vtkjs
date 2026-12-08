import { volumeCorners } from "../../core/stream/tileVolume";
import type { Vec3, Bounds } from "../../core/geometry";
import type { SceneCamera } from "../../core/sceneCamera";
import type { SceneStreamedMember } from "../../core/streamedMember";
import { readTileTransport, TileResponseError } from "../../core/tileResponse";
import type { BufferedResponse } from "../../core/memoryResponse";
import { loadStages, type LoadStage } from "../../core/stream/loadStages";
import type { RequestTicket } from "../../core/stream/requestQueue";
import {
  compareReplacementRequests,
  mayRequestUnderCacheLimit,
  selectionRequestRank,
} from "../../core/stream/requestPriority";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import {
  type BudgetGroup,
  type SelectionEngine,
} from "../../core/stream/selectionEngine";
import { createTileData, type TileDemand } from "../../core/stream/tileData";
import type {
  DecodeTileRequest,
  DecodeWorkerPoolHandle,
  PreparedTileset,
  TextureCapabilities,
} from "../decode/types";
import {
  SPLAT_TUPLE_FLOATS,
  type SplatColorUpdate,
  type SplatTilePages,
} from "../splatPageData";
import type { MeshTilePages } from "../meshPageData";
import { buildTransferList } from "../decode/transfer";
import type { ParsedSubtree } from "../subtree";
import {
  readTilesetDocumentBytes,
  type GeometricErrorScale,
  type TilesetContentFetch,
  type TilesetFetch,
  type TilesetTile,
} from "../tilesetSource";
import { implicitHierarchy, implicitTileId } from "./implicitTileset";
import {
  createTilesetSelection,
  type TilesetSelection,
} from "./tilesetSelection";
import { createTilesetTreeBuilder, type TilesetTree } from "./tilesetTree";

export type TilesetPageTile = {
  readonly mesh?: MeshTilePages;
  readonly splat?: SplatTilePages;
  readonly ignoredExtensions?: readonly string[];
  readonly bytes: number;
};

export type TilesetDrawSet = {
  readonly wanted: readonly TilesetPageTile[];
  readonly displayed: readonly TilesetPageTile[];
};

export type TilesetStreamOptions = {
  readonly endpoint: string;
  readonly member?: string;
  readonly revision: string;
  readonly tilesetToScene: readonly number[];
  readonly workers: DecodeWorkerPoolHandle;
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly textureCapabilities?: () => TextureCapabilities;
  readonly wasm?: DecodeTileRequest["wasm"];
  readonly maximumErrorCssPx?: number;
  readonly budget: BudgetGroup;
  readonly selection?: TilesetSelection;
  readonly resources: ResourcePipeline;
  readonly isReady: (data: TilesetPageTile) => boolean;
  readonly retainContent?: (data: TilesetPageTile) => void;
  readonly applyColors?: (
    data: SplatTilePages,
    updates: readonly SplatColorUpdate[],
  ) => void;
  readonly fetchTileset?: TilesetFetch;
  readonly fetchContent?: TilesetContentFetch;
  readonly fetchSubtree?: TilesetContentFetch;
  readonly onError?: (error: unknown) => void;
};

const empty: TilesetDrawSet = { wanted: [], displayed: [] };
const sameEye = (a: Vec3 | undefined, b: Vec3) =>
  !!a && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

export const createTilesetStream = (
  options: TilesetStreamOptions,
): SceneStreamedMember<TilesetDrawSet> & {
  readonly engine: SelectionEngine;
  changed(): void;
  setErrorTarget(value: number): void;
  sceneBounds(): Bounds | undefined;
} => {
  const { resources } = options;
  const external = new URL(
    options.endpoint,
    globalThis.location?.href ?? "http://localhost/",
  );
  const file = external.pathname.endsWith(".json");
  const root = file ? new URL(".", external) : external;
  const absoluteEndpoint = root.href.replace(/\/$/, "");
  const endpoint = file
    ? absoluteEndpoint
    : options.endpoint.replace(/\/$/, "");
  const manifest = file ? external.href : endpoint + "/tileset.json";
  const read = options.fetchContent ?? globalThis.fetch;
  const readSubtree = options.fetchSubtree ?? globalThis.fetch;
  const buildTree = createTilesetTreeBuilder();
  let rootTile: TilesetTile | undefined;
  let placed: PreparedTileset["placed"];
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
    if (!rootTile) return;
    const root = rootTile;
    const hierarchy = root.implicitTiling
      ? implicitHierarchy(
          root,
          new Map(
            [...subtreeRecords.values()].map(({ id, parsed }) => [id, parsed]),
          ),
          (id) => subtreeRecords.state(selection.prefix + id) === "failed",
        )
      : undefined;
    unknownSubtrees = hierarchy?.unknownRequestByTileId ?? new Map();
    tree = buildTree({
      keyPrefix: selection.prefix,
      root: hierarchy?.root ?? root,
      placed,
      modelMatrix: options.tilesetToScene,
      geometricErrorScale: options.geometricErrorScale,
      count: (tile) => counts.get(selection.prefix + tile.id) ?? 0,
      triangles: (tile) => triangles.get(selection.prefix + tile.id) ?? 0,
      costKnown: (tile) => counts.has(selection.prefix + tile.id),
      childrenPending: (tile) => unknownSubtrees.has(tile.id),
    });
    publishTree();
    changed();
  };

  let errorTarget = options.maximumErrorCssPx ?? 16;
  const counts = new Map<string, number>();
  const triangles = new Map<string, number>();
  const shared = options.selection ?? createTilesetSelection();
  const { engine } = shared;
  const selection = shared.register((key) => {
    if (
      !tree?.tileOf(key)?.contentUrl &&
      subtreeRecords.state(key) === "failed"
    )
      return "failed";
    const packed = contents.get(key);
    return packed
      ? options.isReady(packed)
        ? "ready"
        : "loading"
      : contents.state(key);
  });
  const publishTree = () =>
    selection.setTree(
      tree && active
        ? {
            root: tree.root,
            errorTargetPx: errorTarget,
            budgetGroup: options.budget,
          }
        : undefined,
    );
  const owns = (key: string) => key.startsWith(selection.prefix);
  let selectionPass = -1;
  const stopPressure = resources.onCachePressure(changed);
  const contents = createTileData<TilesetPageTile>({
    member: options.member,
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
          const response = await readTileTransport(contentUrl, () =>
            read(contentUrl, { signal }),
          );
          if (!response.ok)
            throw new TileResponseError("3D tile", response.status);
          const content = await readTileTransport(contentUrl, () =>
            response.arrayBuffer(),
          );
          return {
            next: {
              lane: "decode",
              canStart: () => options.workers.hasCapacity?.() ?? true,
              async run(signal) {
                const depth =
                  tile.implicitAddress?.level ?? tile.id.split("/").length - 1;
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
                  prepareMeshPages: { id: tile.id, depth },
                  prepareSplatPages: {
                    id: tile.id,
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
                  triangles.set(
                    key,
                    mesh?.primitives.reduce(
                      (total, { indices }) => total + indices.length / 3,
                      0,
                    ) ?? 0,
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
                  const ignoredExtensions = result.ignoredExtensions;
                  const diagnosticBytes =
                    ignoredExtensions?.reduce(
                      (bytes, name) => bytes + name.length * 2,
                      0,
                    ) ?? 0;
                  return {
                    value: {
                      mesh,
                      splat,
                      ignoredExtensions,
                      bytes:
                        diagnosticBytes +
                        buildTransferList({
                          primitives:
                            splat?.appearance.sources.map(
                              ({ primitive }) => primitive,
                            ) ?? [],
                          meshPages: mesh,
                          splatPages: splat,
                        }).reduce(
                          (size, buffer) => size + buffer.byteLength,
                          0,
                        ),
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
    member: options.member,
    change: rebuild,
    onError: options.onError,
    byteLength: (record) => record.bytes,
    stage(key) {
      const request = unknownSubtrees.get(key.slice(selection.prefix.length))!;
      const descriptor = rootTile!.implicitTiling!;
      return {
        lane: "network",
        url: request.url,
        async run(signal) {
          const response = await readTileTransport(request.url, () =>
            readSubtree(request.url, { signal }),
          );
          if (!response.ok)
            throw new TileResponseError("3D Tiles subtree", response.status);
          const buffer = await readTileTransport(request.url, () =>
            response.arrayBuffer(),
          );
          return {
            next: {
              lane: "decode",
              canStart: () => options.workers.hasCapacity?.() ?? true,
              async run(signal) {
                const bytes = buffer.byteLength;
                const placement = Array.from(
                  options.tilesetToScene,
                ) as DecodeTileRequest["tilesetToScene"];
                const job = options.workers.decode({
                  content: buffer,
                  contentUrl: request.url,
                  revision: options.revision,
                  accumulatedTransform: placement,
                  tilesetToScene: placement,
                  textureCapabilities: {
                    capabilityKey: "webgpu-rgba",
                    compressedFormats: [],
                  },
                  prepareSubtree: {
                    levels: descriptor.subtreeLevels,
                    schema: descriptor.metadataSchema,
                  },
                });
                signal.addEventListener("abort", job.cancel, { once: true });
                try {
                  const { subtree } = await job.promise;
                  if (!subtree)
                    throw new Error("The worker did not prepare the subtree");
                  return { value: { id: request.id, parsed: subtree, bytes } };
                } finally {
                  signal.removeEventListener("abort", job.cancel);
                }
              },
            },
          };
        },
      };
    },
  });
  const source = loadStages<PreparedTileset>(
    resources.requests,
    {
      lane: "network",
      url: manifest,
      async run(signal) {
        const reader = options.fetchTileset ?? globalThis.fetch;
        const response = await readTileTransport(manifest, () =>
          reader(manifest, { signal }),
        );
        if (!response.ok)
          throw new TileResponseError("3D tileset", response.status);
        const body = await readTileTransport(manifest, async () =>
          response.arrayBuffer
            ? {
                content: await readTilesetDocumentBytes(
                  response as BufferedResponse,
                  signal,
                ),
              }
            : { content: new ArrayBuffer(0), document: await response.json() },
        );
        return {
          next: {
            lane: "decode",
            canStart: () => options.workers.hasCapacity?.() ?? true,
            async run(decodeSignal) {
              const placement = Array.from(
                options.tilesetToScene,
              ) as DecodeTileRequest["tilesetToScene"];
              const job = options.workers.decode({
                content: body.content,
                contentUrl: manifest,
                revision: options.revision,
                accumulatedTransform: placement,
                tilesetToScene: placement,
                textureCapabilities: {
                  capabilityKey: "webgpu-rgba",
                  compressedFormats: [],
                },
                prepareTileset: {
                  endpoint,
                  document: body.document,
                  geometricErrorScale: options.geometricErrorScale ?? "maximum",
                },
              });
              decodeSignal.addEventListener("abort", job.cancel, {
                once: true,
              });
              try {
                const { tileset } = await job.promise;
                if (!tileset)
                  throw new Error("The worker did not prepare the tileset");
                return { value: tileset };
              } finally {
                decodeSignal.removeEventListener("abort", job.cancel);
              }
            },
          },
        };
      },
    },
    () => 2,
  );
  void source.result.then(
    ({ tree: serialized, placed: placement }) => {
      if (disposed) return;
      rootTile = JSON.parse(serialized) as TilesetTile;
      placed = placement;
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
      publishTree();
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
      if (next === active) return;
      active = next;
      publishTree();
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
      engine.update(camera, resources.frame);
      for (let index = 0; index < engine.used.size; index += 1) {
        const entry = engine.used.get(index);
        if (!owns(entry.key)) continue;
        contents.use(entry.key);
        const resident = contents.get(entry.key);
        if (resident) options.retainContent?.(resident);
        const tile = tree.tileOf(entry.key);
        for (
          let level = tile?.implicitAddress?.level ?? 0;
          level >= 0;
          level -= 1
        ) {
          const address = tile?.implicitAddress;
          if (
            !address ||
            !rootTile?.implicitTiling ||
            level % rootTile.implicitTiling.subtreeLevels !== 0
          )
            continue;
          const divisor = 2 ** (address.level - level);
          const x = Math.floor(address.x / divisor);
          const y = Math.floor(address.y / divisor);
          subtreeRecords.use(
            selection.prefix + implicitTileId({ level, x, y }),
          );
        }
      }
      if (selectionPass === engine.stats.passes) {
        updateColors(camera.eye);
        return;
      }
      selectionPass = engine.stats.passes;
      const subtreeDemand = new Map<string, TileDemand>();
      for (let index = 0; index < engine.pendingChildren.size; index += 1) {
        const { key, depth } = engine.pendingChildren.get(index);
        if (owns(key)) subtreeDemand.set(key, { depth, priority: 2 });
      }
      subtreeRecords.update(subtreeDemand);

      const tileDemand = new Map<string, TileDemand>();
      const wanted: TilesetPageTile[] = [];
      const ordered = Array.from({ length: engine.wanted.size }, (_, index) =>
        engine.wanted.get(index),
      );
      ordered.sort(compareReplacementRequests);
      for (const [order, entry] of ordered.entries()) {
        if (!owns(entry.key)) continue;
        const data = contents.get(entry.key);
        if (data) wanted.push(data);
        else if (mayRequestUnderCacheLimit(entry, resources.saturated())) {
          tileDemand.set(entry.key, {
            depth: entry.depth,
            priority: selectionRequestRank(order),
          });
        }
      }
      contents.update(tileDemand);
      const displayed: TilesetPageTile[] = [];
      for (let index = 0; index < engine.displayed.size; index += 1) {
        const entry = engine.displayed.get(index);
        if (!owns(entry.key)) continue;
        const data = contents.get(entry.key);
        if (entry.inFrustum && data) displayed.push(data);
      }
      current = { wanted, displayed };
      updateColors(camera.eye);
    },
    drawSet: () => current,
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
      selection.release();
      stopPressure();
      source.cancel();
      relighting?.cancel();
      contents.dispose();
      subtreeRecords.dispose();
      current = empty;
    },
  };
};

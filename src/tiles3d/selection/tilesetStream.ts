import {
  volumeCorners,
  volumeInFrustum,
  type TileVolume,
} from "../../core/stream/tileVolume";
import type { Vec3, Bounds } from "../../core/geometry";
import { multiply } from "../../core/mat4";
import { cullingPlanes, type SceneCamera } from "../../core/sceneCamera";
import {
  copySelectionCamera,
  sameSelectionCamera,
} from "../../core/selectionCamera";
import type { SceneStreamedMember } from "../../core/streamedMember";
import { loadStages } from "../../core/stream/loadStages";
import type { RequestTicket } from "../../core/stream/requestQueue";
import {
  compareReplacementRequests,
  mayRequestUnderCacheLimit,
  selectionRequestRank,
} from "../../core/stream/requestPriority";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import {
  type BudgetGroup,
  type SelectedNode,
  type SelectionEngine,
} from "../../core/stream/selectionEngine";
import { createTileData, type TileDemand } from "../../core/stream/tileData";
import type {
  DecodeTileRequest,
  DecodeWorkerPoolHandle,
  PreparedTileset,
  TextureCapabilities,
} from "../decode/types";
import type {
  HarmonicDegree,
  SplatColorUpdate,
  SplatTilePages,
} from "../splatPageData";
import {
  createTilesetRequestPolicy,
  tilesetDocumentUrl,
  withTilesetRequestRules,
  type TilesetRequestOptions,
} from "../requestPolicy";
import type { RequestRules } from "../../core/stream/requestPolicy";
import {
  TilesetUnsupportedError,
  type GeometricErrorScale,
  type TilesetContentFetch,
  type TilesetFetch,
  type TilesetTile,
} from "../tilesetSource";
import {
  createTilesetDocuments,
  documentRootOrigin,
  packedDocumentBytes,
} from "./tilesetDocuments";
import {
  createTilesetStages,
  type TilesetContentSlot,
  type TilesetPageTile,
  type TilesetSlotRecord,
  type TilesetSubtreeRecord,
} from "./tilesetStages";
import {
  createTilesetSelection,
  type TilesetSelection,
} from "./tilesetSelection";
import {
  createTilesetTreeBuilder,
  placeTilesetVolume,
  type TilesetTree,
} from "./tilesetTree";

export type { TilesetPageTile } from "./tilesetStages";

export type TilesetDrawSet = {
  readonly wanted: readonly TilesetPageTile[];
  readonly displayed: readonly TilesetPageTile[];
};

export type TilesetStreamOptions = TilesetRequestOptions & {
  readonly endpoint: string;
  readonly preparedRoot?: PreparedTileset;
  readonly requestProvider?: "google-maps";
  readonly member?: string;
  readonly revision: string;
  readonly pickMetadata?: boolean;
  readonly tilesetToScene: readonly number[];
  readonly workers: DecodeWorkerPoolHandle;
  readonly geometricErrorScale?: GeometricErrorScale;
  /** Wait for device formats before decoding images. */
  readonly textureCapabilities?: () => TextureCapabilities | undefined;
  readonly wasm?: DecodeTileRequest["wasm"];
  readonly maximumErrorCssPx?: number;
  readonly budget: BudgetGroup;
  readonly maximumPoints?: () => number;
  readonly selection?: TilesetSelection;
  readonly resources: ResourcePipeline;
  readonly isReady: (data: TilesetPageTile) => boolean;
  readonly rendererBytes: (data: TilesetPageTile) => number;
  /**
   * GPU harmonic limit per tileset. At the default zero, upload only the
   * constant term and update colors on the CPU at rest.
   */
  readonly splatHarmonicDegree?: HarmonicDegree;
  readonly retainContent?: (data: TilesetPageTile) => void;
  readonly applyColors?: (
    data: SplatTilePages,
    updates: readonly SplatColorUpdate[],
  ) => void;
  /** Terrain mask cutoff expected by the layer. */
  readonly splatCoverageCutoff: number;
  readonly fetchTileset?: TilesetFetch;
  readonly fetchContent?: TilesetContentFetch;
  readonly fetchSubtree?: TilesetContentFetch;
  readonly onError?: (error: unknown) => void;
};

type Slot = TilesetContentSlot & {
  readonly key: string;
  readonly volume?: TileVolume;
};

// A small subdivision can be prefetched together. Grouping tiles can
// represent entire offscreen subtrees and open only when they enter the view.
const MAX_SIBLING_PREFETCH_COUNT = 8;
const empty: TilesetDrawSet = { wanted: [], displayed: [] };
const sameEye = (a: Vec3 | undefined, b: Vec3): boolean =>
  !!a && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const additiveBranch = (entry: SelectedNode): boolean => {
  for (let node: SelectedNode | null = entry; node; node = node.parent)
    if (node.node.refine === "add") return true;
  return false;
};

export const createTilesetStream = (
  options: TilesetStreamOptions,
): SceneStreamedMember<TilesetDrawSet> & {
  readonly engine: SelectionEngine;
  changed(): void;
  setErrorTarget(value: number): void;
  setVerticalOffset(meters: number): boolean;
  setRequestRules(requestRules: RequestRules): void;
  memoryLimited(): boolean;
  sceneBounds(): Bounds | undefined;
} => {
  const { resources } = options;
  let tilesetToScene = options.tilesetToScene;
  let verticalOffset = 0;
  const localEye = (eye: Vec3): Vec3 =>
    verticalOffset ? [eye[0], eye[1], eye[2] - verticalOffset] : eye;
  const manifest = tilesetDocumentUrl(options.endpoint);
  let policy = createTilesetRequestPolicy(
    manifest,
    options,
    options.requestProvider,
  );
  const documents = createTilesetDocuments();
  const buildTree = createTilesetTreeBuilder();
  let slotsByTile = new WeakMap<TilesetTile, readonly Slot[]>();
  let graftVolumes = new WeakMap<TilesetTile, TileVolume>();
  const pendingSlots = new Map<string, Slot>();
  const costs = new Map<
    string,
    Pick<TilesetSlotRecord, "bytes" | "splats" | "triangles" | "points">
  >();
  const unauthorized = new Set<string>();
  const stages = createTilesetStages({
    member: options.member,
    ...options,
    eye: () => camera && localEye(camera.eye),
    verticalOffset: () => verticalOffset,
    policy: () => policy,
    onUnauthorized: (key) => unauthorized.add(key),
  });
  let tree: TilesetTree | undefined;
  let camera: SceneCamera | undefined;
  let selectionCamera: SceneCamera | undefined;
  let planes: ReturnType<typeof cullingPlanes> = [];
  let current = empty;
  let source: RequestTicket<PreparedTileset> | undefined;
  let sourceFailed = false;
  let active = true;
  let disposed = false;
  let progress = 0;
  let moving = false;
  let memoryLimited = false;
  let admitted = new Set<string>();
  let retainedSelection: {
    readonly contents: () => void;
    readonly subtrees: () => void;
    readonly pages: readonly TilesetPageTile[];
  } = { contents() {}, subtrees() {}, pages: [] };
  let lastEye: Vec3 | undefined;
  let relighting: RequestTicket<readonly SplatColorUpdate[]> | undefined;
  const coloredFrom = new WeakMap<SplatTilePages, Vec3>();

  const changed = () => {
    progress += 1;
    engine.invalidate();
    resources.invalidate();
  };

  const slots = (tile: TilesetTile): readonly Slot[] => {
    const known = slotsByTile.get(tile);
    if (known) return known;
    const document = documents.owner(tile);
    if (!document) return [];
    const result = tile.contents.map((reference, index) => {
      const externalId = tile.id + "/@content" + index;
      const volume = reference.boundingVolume;
      return {
        key: selection.prefix + externalId,
        id: tile.contents.length === 1 ? tile.id : externalId,
        externalId,
        reference,
        tile,
        document,
        volume: volume
          ? placeTilesetVolume(
              volume,
              tilesetToScene,
              multiply(tilesetToScene, tile.worldTransform),
            )
          : undefined,
      };
    });
    slotsByTile.set(tile, result);
    return result;
  };
  const geometrySlots = (tile: TilesetTile) => {
    const available = slots(tile);
    let chosen: Slot[] | undefined;
    for (let itemIndex = 0; itemIndex < available.length; itemIndex += 1) {
      const slot = available[itemIndex]!;
      if (
        !contents.get(slot.key)?.external &&
        (!slot.volume || volumeInFrustum(slot.volume, planes))
      )
        chosen?.push(slot);
      else chosen ??= available.slice(0, itemIndex);
    }
    return chosen ?? available;
  };

  let errorTarget = options.maximumErrorCssPx ?? 16;
  const shared = options.selection ?? createTilesetSelection();
  const { engine } = shared;
  const selection = shared.register((key) => {
    const tile = tree?.tileOf(key);
    if (!tile) return "unloaded";
    const subtree = documents.pendingSubtree(tile);
    if (subtree && subtreeRecords.state(subtree.id) === "failed")
      return "failed";
    const selected = geometrySlots(tile);
    if (!selected.length) return "ready";
    let drawable = false;
    for (const { key } of selected) {
      const record = contents.get(key);
      if (record?.page && options.isReady(record.page)) {
        drawable = true;
      } else {
        const state = contents.state(key);
        if (state === "ready") return "loading";
        if (state !== "failed") return state;
      }
    }
    return drawable ? "ready" : "failed";
  });
  const rootKey = selection.prefix + "@document";
  const owns = (key: string) => key.startsWith(selection.prefix);
  const stopPressure = resources.onCachePressure(changed);
  let selectionPass = -1;

  const publishTree = () => {
    const current = tree;
    selection.setTree(
      current && active
        ? {
            root: current.root,
            eligible(node, view) {
              if (!current.eligible(node, view.position)) return false;
              const tile = current.tileOf(node.key);
              const volume = tile && graftVolumes.get(tile);
              return !volume || volumeInFrustum(volume, view.planes);
            },
            prefetchSibling: (child, siblingCount, parent) =>
              siblingCount <= MAX_SIBLING_PREFETCH_COUNT &&
              child.hasContent &&
              parent.count === 0,
            errorTargetPx: errorTarget,
            budgetGroup: options.budget,
          }
        : undefined,
    );
  };

  const tileCost = (
    tile: TilesetTile,
    field: "splats" | "triangles" | "points" | "bytes",
  ) =>
    geometrySlots(tile).reduce(
      (sum, { key }) => sum + (costs.get(key)?.[field] ?? 0),
      0,
    );

  // Splat siblings outside the view must not block a replacement or spend
  // its draw budget. Warm only nearby neighbors of the displayed cut, once
  // visible work has drained. A cached cost survives eviction, so pressure
  // cannot cause a cycle of speculative downloads.
  const prefetchSplats = (
    currentTree: TilesetTree,
    eye: Vec3,
    demand: Map<string, TileDemand>,
  ) => {
    const visited = new Set<string>();
    for (let i = 0; i < engine.displayed.size; i++) {
      const entry = engine.displayed.get(i);
      const parent = entry.parent?.node;
      if (
        !parent ||
        !entry.inFrustum ||
        !entry.leaf ||
        !owns(entry.key) ||
        visited.has(parent.key) ||
        parent.refine === "add" ||
        !entry.node.count
      )
        continue;
      visited.add(parent.key);
      const siblings = parent.children;
      if (!siblings || siblings.length > MAX_SIBLING_PREFETCH_COUNT) continue;
      for (const child of siblings) {
        if (
          engine.isUsed(child.key) ||
          !child.hasContent ||
          !currentTree.eligible(child, eye) ||
          !volumeInFrustum(child.volume, planes, 2)
        )
          continue;
        const tile = currentTree.tileOf(child.key);
        if (!tile || graftVolumes.has(tile)) continue;
        for (const slot of geometrySlots(tile)) {
          if (costs.has(slot.key)) continue;
          pendingSlots.set(slot.key, slot);
          demand.set(slot.key, { depth: entry.depth, priority: 0 });
        }
      }
    }
  };

  const rebuild = () => {
    documents.rebuild(
      new Map(
        [...subtreeRecords.values()].map(({ id, parsed }) => [id, parsed]),
      ),
      (id) => subtreeRecords.state(id) === "failed",
    );
    const root = documents.root(rootKey);
    tree = root
      ? buildTree({
          keyPrefix: selection.prefix,
          root,
          modelMatrix: tilesetToScene,
          usePackedPlacement: verticalOffset === 0,
          geometricErrorScale: options.geometricErrorScale,
          count: (tile) => tileCost(tile, "splats"),
          triangles: (tile) => tileCost(tile, "triangles"),
          bytes: (tile) => tileCost(tile, "bytes"),
          costKnown: (tile) =>
            geometrySlots(tile).every(
              ({ key }) => costs.has(key) || contents.state(key) === "failed",
            ),
          hasContent: (tile) =>
            slots(tile).some(({ key }) => !contents.get(key)?.external),
          children(tile) {
            if (documents.pendingSubtree(tile)) return null;
            const children = slots(tile).flatMap(({ key, volume }) => {
              const child = documents.root(key);
              if (child && volume) graftVolumes.set(child, volume);
              return child ? [child] : [];
            });
            const own = documents.children(tile);
            return children.length ? [...own, ...children] : own;
          },
        })
      : undefined;
    publishTree();
    changed();
  };

  let hierarchyDirty = false;
  const contents = createTileData<TilesetSlotRecord>({
    member: options.member,
    resources,
    byteLength: ({ bytes }) => bytes,
    onError: options.onError,
    change() {
      if (hierarchyDirty) {
        hierarchyDirty = false;
        rebuild();
      } else {
        changed();
      }
    },
    validate({ external }) {
      return external
        ? documents.validate(external.packet, external.path)
        : undefined;
    },
    onPublish(
      { bytes, splats, triangles, points, external, page, unsupportedMetadata },
      key,
    ) {
      costs.set(key, {
        bytes: bytes + (page ? options.rendererBytes(page) : 0),
        splats,
        triangles,
        points,
      });
      if (external) {
        documents.add(key, external.packet, external.origin);
        hierarchyDirty = true;
      }
      for (const { feature, path } of unsupportedMetadata ?? []) {
        options.onError?.(new TilesetUnsupportedError(feature, path));
      }
    },
    onEvict({ external }, key) {
      if (external) {
        documents.drop(key);
        hierarchyDirty = true;
      }
    },
    stage(key) {
      return stages.content(key, pendingSlots.get(key)!);
    },
  });

  const subtreeRecords = createTileData<TilesetSubtreeRecord>({
    resources,
    member: options.member,
    change: rebuild,
    onError: options.onError,
    byteLength: ({ bytes }) => bytes,
    stage(key) {
      return stages.subtree(key, documents.subtreeRequest(key)!);
    },
  });

  const installRoot = (packet: PreparedTileset) => {
    documents.add(rootKey, packet, documentRootOrigin(manifest));
    resources.cache.add(
      rootKey,
      packedDocumentBytes(packet),
      0,
      resources.frame,
      () => {
        documents.drop(rootKey);
        rebuild();
      },
      options.member,
    );
    rebuild();
  };
  const startRoot = () => {
    if (options.preparedRoot) {
      installRoot(options.preparedRoot);
      return;
    }
    const loading = loadStages(
      resources.requests,
      stages.root(rootKey, manifest),
      // Keep bounds available for framing hidden datasets.
      () => 2,
    );
    source = loading;
    void loading.result.then(
      (packet) => {
        if (disposed || source !== loading) return;
        source = undefined;
        installRoot(packet);
      },
      (error: unknown) => {
        if (disposed || source !== loading) return;
        source = undefined;
        sourceFailed = true;
        options.onError?.(error);
        changed();
      },
    );
  };
  startRoot();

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
    memoryLimited: () => memoryLimited,
    setRequestRules(rules) {
      policy = withTilesetRequestRules(policy, rules);
      for (const key of unauthorized) {
        if (key === rootKey && sourceFailed) {
          sourceFailed = false;
          startRoot();
        } else if (
          contents.retryFailed(key) ||
          subtreeRecords.retryFailed(key)
        ) {
          hierarchyDirty = true;
        }
      }
      unauthorized.clear();
      if (hierarchyDirty) {
        hierarchyDirty = false;
        rebuild();
      } else {
        changed();
      }
    },
    setVerticalOffset(meters) {
      if (!Number.isFinite(meters))
        throw new RangeError("Vertical offset must be finite");
      if (meters === verticalOffset) return false;
      verticalOffset = meters;
      // Packed volumes and decoded geometry use the original placement.
      // Reposition selection without invalidating resident content or requests.
      const matrix = [...options.tilesetToScene];
      matrix[14] = matrix[14]! + meters;
      tilesetToScene = matrix;
      slotsByTile = new WeakMap();
      graftVolumes = new WeakMap();
      rebuild();
      return true;
    },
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
      if (selectionCamera && sameSelectionCamera(selectionCamera, next)) return;
      selectionCamera = copySelectionCamera(next);
      planes = cullingPlanes(next);
    },
    setActive(next) {
      if (next === active) return;
      active = next;
      publishTree();
      if (!active) {
        current = empty;
        memoryLimited = false;
        contents.update(new Map());
        subtreeRecords.update(new Map());
      }
      changed();
    },
    beginInteraction() {
      moving = true;
      selectionPass = -1;
    },
    endInteraction() {
      moving = false;
      selectionPass = -1;
      resources.invalidate();
    },
    prepareFrame() {
      if (!active || disposed || !camera) return;
      if (!tree) {
        if (!source && !sourceFailed) startRoot();
        return;
      }
      resources.cache.markUsed(rootKey, resources.frame);
      engine.update(camera, resources.frame);
      const updated = selectionPass !== engine.stats.passes;
      if (updated) {
        const candidates: SelectedNode[] = [];
        const hierarchy = new Set<string>();
        for (let index = 0; index < engine.used.size; index += 1) {
          const entry = engine.used.get(index);
          if (!owns(entry.key)) continue;
          const tile = tree.tileOf(entry.key);
          if (!tile) continue;
          const subtree = documents.residentSubtree(tile);
          if (subtree) hierarchy.add(subtree.id);
          if (entry.inFrustum && entry.node.hasContent && additiveBranch(entry))
            candidates.push(entry);
        }
        let capacity = resources.cache.maxBytes;
        const root = documents.root(rootKey);
        const rootDocument = root && documents.owner(root);
        if (rootDocument) capacity -= packedDocumentBytes(rootDocument.packet);
        for (const key of hierarchy)
          capacity -= subtreeRecords.get(key)?.bytes ?? 0;
        candidates.sort(
          (a, b) =>
            a.depth - b.depth ||
            b.error - a.error ||
            a.centerOffset - b.centerOffset ||
            (a.key < b.key ? -1 : 1),
        );
        admitted = new Set();
        memoryLimited = false;
        // Admit a prefix independent of cache history. Learn one unknown tile
        // cost at a time, starting with coarse visible coverage.
        let pointsLeft = options.maximumPoints?.() ?? Infinity;
        for (const entry of candidates) {
          const tile = tree.tileOf(entry.key)!;
          const points = tileCost(tile, "points");
          const onlyPoints =
            points > 0 &&
            tileCost(tile, "splats") === 0 &&
            tileCost(tile, "triangles") === 0 &&
            entry.node.costKnown;
          if (onlyPoints && pointsLeft <= 0) continue;
          const bytes = entry.node.bytes;
          if (bytes > capacity) {
            memoryLimited = true;
            break;
          }
          admitted.add(entry.key);
          capacity -= bytes;
          pointsLeft -= points;
          if (!entry.node.costKnown) break;
        }
      }
      if (updated) {
        const contentIds: string[] = [];
        const subtreeIds: string[] = [];
        const pageList: TilesetPageTile[] = [];
        for (let itemIndex = 0; itemIndex < engine.used.size; itemIndex += 1) {
          const item = engine.used.get(itemIndex);
          if (!owns(item.key)) continue;
          const mapTile = tree.tileOf(item.key);
          if (!mapTile) continue;
          const subtree = documents.residentSubtree(mapTile);
          if (subtree) subtreeIds.push(subtree.id);
          const retain = !additiveBranch(item) || admitted.has(item.key);
          for (const { key: tileKey } of slots(mapTile)) {
            const row = contents.get(tileKey);
            if (row?.external || retain) contentIds.push(tileKey);
            if (retain && row?.page) pageList.push(row.page);
          }
        }
        retainedSelection = {
          contents: contents.retainer(contentIds),
          subtrees: subtreeRecords.retainer(subtreeIds),
          pages: pageList,
        };
      }
      // Changed inputs invalidate selection, so unchanged passes can share a
      // result.
      retainedSelection.contents();
      retainedSelection.subtrees();
      for (const page of retainedSelection.pages) options.retainContent?.(page);
      if (!updated) {
        updateColors(localEye(camera.eye));
        return;
      }
      selectionPass = engine.stats.passes;
      const subtreeDemand = new Map<string, TileDemand>();
      for (let index = 0; index < engine.pendingChildren.size; index += 1) {
        const { key, depth } = engine.pendingChildren.get(index);
        if (!owns(key)) continue;
        const tile = tree.tileOf(key);
        const pending = tile && documents.pendingSubtree(tile);
        if (pending) subtreeDemand.set(pending.id, { depth, priority: 2 });
      }
      subtreeRecords.update(subtreeDemand);

      const tileDemand = new Map<string, TileDemand>();
      const wanted: TilesetPageTile[] = [];
      const ordered = Array.from({ length: engine.wanted.size }, (_, index) =>
        engine.wanted.get(index),
      );
      ordered.sort(compareReplacementRequests);
      pendingSlots.clear();
      for (const [order, entry] of ordered.entries()) {
        if (!owns(entry.key)) continue;
        const tile = tree.tileOf(entry.key);
        if (!tile) continue;
        const additive = additiveBranch(entry);
        if (additive && !admitted.has(entry.key)) continue;
        for (const slot of geometrySlots(tile)) {
          const record = contents.get(slot.key);
          if (record?.page) {
            wanted.push(record.page);
          } else if (
            additive ||
            mayRequestUnderCacheLimit(entry, resources.saturated())
          ) {
            pendingSlots.set(slot.key, slot);
            tileDemand.set(slot.key, {
              depth: entry.depth,
              priority: selectionRequestRank(order),
            });
          }
        }
      }
      if (
        !moving &&
        !tileDemand.size &&
        !subtreeDemand.size &&
        !resources.saturated()
      )
        prefetchSplats(tree, camera.eye, tileDemand);
      contents.update(tileDemand);
      pendingSlots.clear();

      const displayed: TilesetPageTile[] = [];
      const drawn = new Set<string>();
      for (let index = 0; index < engine.displayed.size; index += 1) {
        const entry = engine.displayed.get(index);
        if (!owns(entry.key) || !entry.inFrustum) continue;
        const tile = tree.tileOf(entry.key);
        if (!tile) continue;
        if (additiveBranch(entry) && !admitted.has(entry.key)) continue;
        let missingAncestor = false;
        for (let parent = entry.parent; parent; parent = parent.parent) {
          if (parent.node.refine !== "add" || drawn.has(parent.key)) continue;
          const parentTile = tree.tileOf(parent.key);
          if (
            parentTile &&
            geometrySlots(parentTile).some(
              ({ key }) => contents.state(key) !== "failed",
            )
          ) {
            missingAncestor = true;
            break;
          }
        }
        if (missingAncestor) continue;
        for (const { key } of geometrySlots(tile)) {
          const page = contents.get(key)?.page;
          if (page) {
            displayed.push(page);
            drawn.add(entry.key);
          }
        }
      }
      current = { wanted, displayed };
      updateColors(localEye(camera.eye));
    },
    drawSet: () => current,
    workInputs() {
      return {
        physicalTileOperations: contents.pending,
        physicalHierarchyOperations:
          Number(Boolean(source)) + subtreeRecords.pending,
        work: {
          operations:
            Number(Boolean(source)) +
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
      source?.cancel();
      relighting?.cancel();
      resources.cache.remove(rootKey);
      contents.dispose();
      subtreeRecords.dispose();
      current = empty;
    },
  };
};

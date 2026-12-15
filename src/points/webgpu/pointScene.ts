import type { Mat16 } from "../../core/mat4";
import { transformPoint, transformVector, IDENTITY } from "../../core/mat4";
import type { Bounds } from "../../core/geometry";
import { fallbackBudgets } from "../../core/deviceBudgets";
import { projectedErrorCssPx, type SceneCamera } from "../../core/sceneCamera";
import type { SceneStreamedMember } from "../../core/streamedMember";
import {
  createSelectionEngine,
  type SelectedNode,
  type StreamNode,
} from "../../core/stream/selectionEngine";
import { selectionRequestRank } from "../../core/stream/requestPriority";
import { createTileData, type TileDemand } from "../../core/stream/tileData";
import { createTileVolume } from "../../core/stream/tileVolume";
import type { SceneHost } from "../../webgpu/sceneHost";
import { childKeys, keyFromString, keyToString, ROOT_KEY } from "../octree";
import { pickPointInTiles } from "../../core/pointPicking";
import {
  autoDiameterCssPx,
  normalizePresentation,
  type NormalizedPresentation,
  type PointPresentation,
} from "../pointPresentation";
import {
  maxDecodedPointBytes,
  pointTileByteLimit,
  tileBytes,
  type NodeInfo,
  type TileData,
  type TileSource,
} from "../tileSource";
import {
  pointPageByteLimit,
  pointPageBytes,
  pointGpuTupleBytes,
  type PointPageDraw,
  type PointPageTile,
} from "../../webgpu/pointPageLayer";
import { registerPointSource } from "../../webgpu/sharedPointLayer";

type Dataset = {
  readonly id: string;
  readonly source: TileSource;
  readonly placement: Mat16;
  readonly spacingScale: number;
  presentation: NormalizedPresentation;
  readonly errorTarget?: number;
  readonly onError?: (error: unknown) => void;
  active: boolean;
};

type Entry = {
  readonly dataset: Dataset;
  readonly info: NodeInfo;
  readonly page: string;
};
type PointDrawSet = {
  readonly load: readonly PointPageTile[];
  readonly draw: readonly PointPageDraw[];
};
const empty: PointDrawSet = { load: [], draw: [] };
const rootKey = keyToString(ROOT_KEY);
const namespaced = (id: string, key: string) => id + "\x00" + key;

const place = (tile: TileData, matrix: Mat16): TileData => {
  if (matrix === IDENTITY) return tile;
  const origin = transformPoint(matrix, tile.origin);
  const positions = new Float32Array(tile.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const xyz = transformVector(matrix, [
      tile.positions[i]!,
      tile.positions[i + 1]!,
      tile.positions[i + 2]!,
    ]);
    positions.set(xyz, i);
  }
  return { ...tile, origin, positions };
};

const volume = ({ min, max }: Bounds, transform: Mat16) =>
  createTileVolume(
    {
      center: [
        (min[0] + max[0]) / 2,
        (min[1] + max[1]) / 2,
        (min[2] + max[2]) / 2,
      ],
      halfAxes: [
        (max[0] - min[0]) / 2,
        0,
        0,
        0,
        (max[1] - min[1]) / 2,
        0,
        0,
        0,
        (max[2] - min[2]) / 2,
      ],
    },
    transform,
  );

const createPointScene = (host: SceneHost, releaseScene: () => void) => {
  const { resources } = host;
  const datasets = new Map<string, Dataset>();
  const entries = new Map<string, Entry>();
  let camera: SceneCamera | undefined;
  let result = empty;
  let revision = 0;
  let pointLimit = host.budgets()?.budgets.points ?? fallbackBudgets.points;
  let pointBudget = pointLimit;
  let memoryLimited = false;
  let desired: readonly SelectedNode[] = [];
  let hierarchyPages = new Set<string>();

  const changed = () => {
    engine.invalidate();
    resources.invalidate();
    revision += 1;
  };

  const budget = {
    get maxCount() {
      return pointLimit;
    },
  };
  const engine = createSelectionEngine({
    trees: [],
    errorTargetPx: 1,
    progressive: true,
    contentState({ key }) {
      const tile = payloads.get(key);
      if (tile) return layer.ready(tile) ? "ready" : "loading";
      return payloads.state(key);
    },
  });
  const layer = registerPointSource(host, {
    drawSet: () => result,
    maximumPoints: () => pointLimit,
    onReady: changed,
    onError(error, tile) {
      datasetFor(tile.key)?.onError?.(error);
    },
  });

  const nodes = new Map<string, StreamNode>();
  const makeNode = (key: string): StreamNode => {
    const { dataset, info } = entries.get(key)!;
    const node: StreamNode = {
      key,
      volume: volume(info.bounds, dataset.placement),
      geometricError: info.spacing * dataset.spacingScale,
      hasContent: info.pointCount > 0 && !info.pageRef,
      count: info.pointCount,
      bytes:
        pointTileByteLimit(info.pointCount) + pointPageBytes(info.pointCount),
      refine: "add",
      children: null,
    };
    nodes.set(key, node);
    return node;
  };

  const expand = (node: StreamNode): readonly StreamNode[] | null => {
    const { dataset, info } = entries.get(node.key)!;
    if (info.pageRef) return null;
    return (info.children ?? childKeys(info.key)).flatMap((key) => {
      const id = namespaced(dataset.id, keyToString(key));
      return entries.has(id) ? [nodes.get(id) ?? makeNode(id)] : [];
    });
  };

  const rebuild = () => {
    entries.clear();
    nodes.clear();
    for (const page of pages.values()) {
      for (const info of page.nodes) {
        const key = namespaced(page.dataset.id, keyToString(info.key));
        const old = entries.get(key);
        if (!old || old.info.pageRef)
          entries.set(key, { dataset: page.dataset, info, page: page.key });
      }
    }
    engine.setTrees(
      [...datasets.values()].flatMap((dataset) => {
        const key = namespaced(dataset.id, rootKey);
        return dataset.active && entries.has(key)
          ? [
              {
                root: makeNode(key),
                expand,
                errorTargetPx: dataset.errorTarget,
                budgetGroup: budget,
              },
            ]
          : [];
      }),
    );
    changed();
  };
  const datasetFor = (key: string) =>
    datasets.get(key.slice(0, key.indexOf("\x00")))!;
  const localKey = (key: string) =>
    keyFromString(key.slice(key.indexOf("\x00") + 1));
  const hierarchyBytes = (page: { nodes: readonly NodeInfo[] }) =>
    page.nodes.length * 192;
  const pages = createTileData<{
    key: string;
    dataset: Dataset;
    nodes: readonly NodeInfo[];
  }>({
    resources,
    byteLength: hierarchyBytes,
    member: ({ dataset }) => dataset.id,
    change: rebuild,
    onError: (error, key) => datasetFor(key)?.onError?.(error),
    stage(key) {
      const dataset = datasetFor(key);
      const voxel = localKey(key);
      const { source } = dataset;
      const staged = source.stagedNodes?.(voxel);
      return {
        lane: "network",
        url: staged?.url,
        canStart: staged
          ? undefined
          : () => source.canRead?.("hierarchy", voxel) ?? true,
        async run(signal) {
          const nodes = staged
            ? await staged.read(signal)
            : await source.nodes(voxel, { signal });
          return { value: { key, dataset, nodes } };
        },
      };
    },
  });
  const payloads = createTileData<PointPageTile>({
    resources,
    byteLength: ({ data }) => tileBytes(data),
    member: ({ member }) => member,
    change: changed,
    onError: (error, key) => datasetFor(key)?.onError?.(error),
    stage(key) {
      const { dataset, info } = entries.get(key)!;
      const canStart = () => dataset.source.canRead?.("tile", info.key) ?? true;
      const tile = (data: TileData) => ({
        value: {
          key,
          depth: info.key.level,
          member: dataset.id,
          data: place(data, dataset.placement),
        },
      });
      const staged = dataset.source.stagedTile?.(info.key);
      if (staged) {
        return {
          lane: "network",
          url: staged.url,
          canStart,
          async run(signal) {
            const decode = await staged.read(signal);
            return {
              next: {
                lane: "decode",
                canStart,
                run: async (signal) => tile(await decode(signal)),
              },
            };
          },
        };
      }
      return {
        lane: "network",
        canStart,
        run: async (signal) =>
          tile(await dataset.source.loadTile(info.key, { signal })),
      };
    },
  });

  const member: SceneStreamedMember<PointDrawSet> = {
    setSceneCamera(next) {
      camera = next;
    },
    setActive() {},
    beginInteraction() {},
    endInteraction() {},
    prepareFrame() {
      if (!camera) return;
      const updated = engine.update(camera, resources.frame);
      const hierarchy = new Map<string, TileDemand>();
      const firstPendingDepth = new Map<Dataset, number>();
      for (const dataset of datasets.values()) {
        const key = namespaced(dataset.id, rootKey);
        if (dataset.active) hierarchy.set(key, { depth: 0, priority: 2 });
      }
      if (updated) {
        hierarchyPages = new Set(hierarchy.keys());
        const visible: SelectedNode[] = [];
        for (let i = 0; i < engine.used.size; i += 1) {
          const item = engine.used.get(i);
          const entry = entries.get(item.key)!;
          hierarchyPages.add(entry.page);
          if (item.inFrustum && item.node.hasContent) visible.push(item);
        }
        for (let i = 0; i < engine.pendingChildren.size; i += 1) {
          const { key, depth } = engine.pendingChildren.get(i);
          hierarchy.set(key, { depth, priority: 2 });
          const { dataset: dataSet } = entries.get(key)!;
          firstPendingDepth.set(
            dataSet,
            Math.min(depth, firstPendingDepth.get(dataSet) ?? Infinity),
          );
        }
        pages.update(hierarchy);

        let bytesLeft = resources.cache.maxBytes;
        for (const key of hierarchyPages) {
          const page = pages.get(key);
          if (page) bytesLeft -= hierarchyBytes(page);
        }
        const device = host.webGpuDevice()?.getHandle();
        let gpuBytesLeft = device ? pointPageByteLimit(device) : Infinity;
        const memoryPointLimit = Math.floor(
          Math.min(
            (bytesLeft - pointTileByteLimit(0)) /
              (maxDecodedPointBytes + pointGpuTupleBytes),
            gpuBytesLeft / pointGpuTupleBytes,
          ),
        );
        pointBudget = Math.min(pointLimit, Math.max(0, memoryPointLimit));
        memoryLimited = pointBudget < pointLimit;
        // Admission is a coarse-to-fine prefix of the desired cut. Its cost is
        // known from the hierarchy, so warmed payloads cannot change the cut.
        visible.sort(
          (a, b) =>
            a.depth - b.depth ||
            b.error - a.error ||
            a.centerOffset - b.centerOffset,
        );
        let count = 0;
        let keep = 0;
        for (const item of visible) {
          if (count >= pointBudget) break;
          const gpuBytes = pointPageBytes(item.node.count);
          if (item.node.bytes > bytesLeft || gpuBytes > gpuBytesLeft) {
            memoryLimited = true;
            pointBudget = count;
            break;
          }
          keep += 1;
          count += item.node.count;
          bytesLeft -= item.node.bytes;
          gpuBytesLeft -= gpuBytes;
        }
        visible.length = keep;
        desired = visible;
      }

      for (const key of hierarchyPages) pages.use(key);
      for (const { key } of desired) {
        payloads.use(key);
        const tile = payloads.get(key);
        if (tile) layer.retain(tile);
      }
      if (!updated) return;

      const requests = new Map<string, TileDemand>();
      const waiting: PointPageTile[] = [];
      const drawn = new Set<string>();
      const draw: PointPageDraw[] = [];
      let remaining = pointBudget;
      for (const [i, entry] of desired.entries()) {
        const tile = payloads.get(entry.key);
        if (!tile) {
          // Draw coarse coverage before fetching deeper metadata.
          const { dataset } = entries.get(entry.key)!;
          const depth = firstPendingDepth.get(dataset) ?? Infinity;
          requests.set(entry.key, {
            depth: entry.depth,
            priority: selectionRequestRank(i) + (entry.depth < depth ? 2 : 0),
          });
          continue;
        }
        if (!layer.ready(tile)) {
          waiting.push(tile);
          continue;
        }
        if (remaining <= 0) continue;
        let parent = entry.parent;
        while (parent && !parent.node.hasContent) parent = parent.parent;
        if (parent && !drawn.has(parent.key)) continue;
        drawn.add(entry.key);
        const { dataset } = entries.get(entry.key)!;
        const presentation = dataset.presentation;
        const count = Math.min(remaining, tile.data.pointCount);
        const css =
          presentation.mode === "fixed"
            ? presentation.diameterCssPx
            : autoDiameterCssPx(
                presentation,
                projectedErrorCssPx(
                  camera,
                  entry.node.geometricError,
                  entry.distance,
                ),
              );
        draw.push({ tile, count, diameterCssPx: css, worldSize: 0 });
        remaining -= count;
      }
      payloads.update(requests);
      result = { load: waiting, draw };
    },
    drawSet: () => result,
    workInputs() {
      return {
        work: {
          operations: pages.pending + payloads.pending,
          progressSerial: revision,
        },
        physicalTileOperations: payloads.pending,
        physicalHierarchyOperations: pages.pending,
      };
    },
    dispose() {
      stopBudget();
      layer.release();
      pages.dispose();
      payloads.dispose();
      for (const { source } of datasets.values()) source.dispose?.();
      datasets.clear();
    },
  };
  const stopBudget = host.onBudgets(({ budgets }) => {
    pointLimit = budgets.points;
    changed();
  });
  const registration = host.addWorkMember(member);

  return (dataset: Dataset) => {
    datasets.set(dataset.id, dataset);
    rebuild();
    return {
      engine,
      setActive(active: boolean) {
        dataset.active = active;
        rebuild();
      },
      setPresentation(value: PointPresentation) {
        dataset.presentation = normalizePresentation(value);
        changed();
      },
      setPointBudget(points: number) {
        if (!Number.isFinite(points) || points < 0)
          throw new RangeError("Point budget must be finite and non-negative");
        pointLimit = points;
        changed();
      },
      stats() {
        const stem = namespaced(dataset.id, "");
        const visible = layer
          .presented()
          .filter(({ tile }) => tile.key.startsWith(stem));
        let drawnPoints = 0;
        let minDiameter = Infinity;
        let maxDiameter = 0;
        for (const { count, diameterCssPx } of visible) {
          drawnPoints += count;
          minDiameter = Math.min(minDiameter, diameterCssPx);
          maxDiameter = Math.max(maxDiameter, diameterCssPx);
        }
        return {
          kind: "points" as const,
          pointBudget,
          requestedPointBudget: pointLimit,
          memoryLimited,
          loadPending: pages.pendingFor(stem) + payloads.pendingFor(stem),
          residentBytes: layer.residentBytes(),
          renderer: {
            drawnPoints,
            diameterCssPx: visible.length
              ? ([minDiameter, maxDiameter] as const)
              : null,
            drawnTileIds: visible.map(({ tile }) =>
              tile.key.slice(stem.length),
            ),
          },
        };
      },
      pick(view: SceneCamera, cssX: number, cssY: number) {
        const stem = namespaced(dataset.id, "");
        const tiles = layer.presented().flatMap(({ tile, count }) =>
          tile.key.startsWith(stem)
            ? [
                {
                  origin: tile.data.origin,
                  positions: tile.data.positions,
                  pointCount: count,
                },
              ]
            : [],
        );
        return pickPointInTiles(view, cssX, cssY, tiles);
      },
      release() {
        if (!datasets.delete(dataset.id)) return;
        const stem = namespaced(dataset.id, "");
        for (const [key] of entries)
          if (key.startsWith(stem)) payloads.remove(key);
        for (const page of pages.values())
          if (page.dataset === dataset) pages.remove(page.key);
        pages.remove(namespaced(dataset.id, rootKey));
        dataset.source.dispose?.();
        if (datasets.size) rebuild();
        else {
          registration.release();
          releaseScene();
        }
      },
    };
  };
};

const scenes = new WeakMap<SceneHost, ReturnType<typeof createPointScene>>();

export type PagedPointStats = ReturnType<
  ReturnType<typeof addPagedPointCloud>["stats"]
>;

export const addPagedPointCloud = (
  host: SceneHost,
  options: {
    id: string;
    source: TileSource;
    placement?: Mat16;
    presentation?: PointPresentation;
    errorTarget?: number;
    onError?: (error: unknown) => void;
  },
) => {
  let scene = scenes.get(host);
  if (!scene) {
    scene = createPointScene(host, () => scenes.delete(host));
    scenes.set(host, scene);
  }
  const matrix = options.placement && Array.from(options.placement);
  const placement = matrix?.some((value, i) => value !== IDENTITY[i])
    ? matrix
    : IDENTITY;
  const axisLength = (i: number) =>
    Math.hypot(placement[i]!, placement[i + 1]!, placement[i + 2]!);
  return scene({
    ...options,
    active: true,
    placement,
    spacingScale: Math.max(axisLength(0), axisLength(4), axisLength(8)),
    presentation: normalizePresentation(options.presentation),
  });
};

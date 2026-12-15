import { retryTileRequest } from "../core/retryPolicy";
import { TileResponseError, TileTransportError } from "../core/tileResponse";
/**
 * TileSource reading COPC (Cloud-Optimized Point Cloud) files directly via
 * the 'copc' package, typically over HTTP Range requests, so any static
 * file host serves LOD point clouds with no tile server at all.
 *
 * Positions are delivered tile-local against each node's cube center (the
 * per-tile Float32 precision pattern); `TileData.origin` restores world
 * coordinates. Coordinates stay in the file's CRS.
 */

import { Copc, Hierarchy } from "copc";

import { openCopc } from "./copcOpen";

import {
  ROOT_KEY,
  keyFromString,
  keyToString,
  nodeBounds,
  nodeCube,
  pointSpacing,
  type VoxelKey,
} from "./octree";
import type { Bounds } from "../core/geometry";
import { orderTileForProgressiveDrawing } from "../core/pointProgressiveOrder";
import type {
  LoadOptions,
  NodeInfo,
  TileData,
  TileSource,
  TileSourceMetadata,
} from "./tileSource";

export type RangeGetter = (
  begin: number,
  end: number,
  signal?: AbortSignal,
) => Promise<Uint8Array>;

export type CopcTileSourceOptions = {
  /** URL fetched via HTTP Range requests, or a custom byte-range getter. */
  source: string | RangeGetter;
  /** An initialized laz-perf module, used by worker-hosted sources. */
  lazPerf?: NonNullable<
    Parameters<typeof Copc.loadPointDataView>[3]
  >["lazPerf"];
};

const ABORT_CHECK_STRIDE = 4096;
/**
 * Length of a shorter response that is proven to end at the file's EOF.
 *
 * Range servers clamp an oversized final range to the resource length. That
 * is complete data, not a truncated transfer, but only `Content-Range` can
 * distinguish it from a connection that ended early. Unknown totals and
 * partial subranges therefore remain failures.
 */
const eofClampedLength = (
  contentRange: string | null,
  requestedBegin: number,
  requestedEnd: number,
): number | null => {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(
    contentRange?.trim() ?? "",
  );
  if (match === null) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  const total = Number(match[3]);
  if (![first, last, total].every(Number.isSafeInteger)) return null;
  if (
    first !== requestedBegin ||
    last < first ||
    last + 1 !== total ||
    last >= requestedEnd - 1
  ) {
    return null;
  }
  return last - first + 1;
};

type ByteRangeReader = (
  begin: number,
  end: number,
  signal?: AbortSignal,
) => Promise<Uint8Array<ArrayBuffer>>;

const httpRangeGetter =
  (url: string): ByteRangeReader =>
  async (begin, end, signal) => {
    signal?.throwIfAborted();
    if (begin < 0 || end < 0 || begin > end)
      throw new Error("Invalid byte range " + begin + "-" + end);
    const expectedLength = end - begin;
    if (expectedLength === 0) return new Uint8Array();
    const range = begin + "-" + (end - 1);
    const description = "Fetching bytes " + range + " from " + url;
    return retryTileRequest(
      description,
      async (attemptSignal) => {
        const response = await fetch(url, {
          headers: { Range: "bytes=" + range },
          signal: attemptSignal,
        });
        if (response.status !== 206) {
          void response.body?.cancel().catch(() => {});
          throw new TileResponseError(description, response.status);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const clampedLength = eofClampedLength(
          response.headers.get("content-range"),
          begin,
          end,
        );
        if (
          bytes.byteLength !== expectedLength &&
          bytes.byteLength !== clampedLength
        )
          throw new TileTransportError(
            description +
              ": Expected " +
              expectedLength +
              " bytes, received " +
              bytes.byteLength,
          );
        attemptSignal.throwIfAborted();
        return bytes;
      },
      signal,
    );
  };

export const copcByteRanges = (source: string | Blob): ByteRangeReader => {
  if (typeof source === "string") return httpRangeGetter(source);
  return async (begin, end, signal) => {
    signal?.throwIfAborted();
    const bytes = new Uint8Array(await source.slice(begin, end).arrayBuffer());
    signal?.throwIfAborted();
    return bytes;
  };
};

/** One node's decoded points, as the copc reader hands them back. */
type PointDataView = Awaited<ReturnType<typeof Copc.loadPointDataView>>;

/** LAS point-data record formats carrying Red/Green/Blue channels. */
const RGB_POINT_FORMATS = new Set([2, 3, 5, 7, 8, 10]);

/**
 * The data extent from the LAS header, or nothing when the header does not
 * carry a usable one. An unset extent reads as zeros and an inverted one as a
 * negative box; either would frame a host's camera on empty space, which is
 * worse than leaving it with the octree cube it would have used anyway.
 */
const headerBounds = ({ min, max }: Copc["header"]): Bounds | undefined => {
  const usable = min.every((low, axis) => {
    const high = max[axis]!;
    return Number.isFinite(low) && Number.isFinite(high) && high >= low;
  });
  if (!usable) return undefined;
  if (min.every((value, axis) => value === max[axis])) return undefined;
  return {
    min: [min[0], min[1], min[2]],
    max: [max[0], max[1], max[2]],
  };
};

/**
 * copc has no cancellation hook. Forward aborts to range reads and check
 * between batches of decoded points. Synchronous work retains its slot.
 */
const abortableGetter = (
  getter: RangeGetter,
  signal: AbortSignal | undefined,
): RangeGetter =>
  signal === undefined
    ? getter
    : (begin, end) => {
        signal.throwIfAborted();
        return getter(begin, end, signal);
      };

/**
 * Bits to drop from every RGB channel of this asset, sampled once at open.
 *
 * LAS keeps RGB in 16-bit fields whatever the real depth and no header field
 * states which, so the depth has to be observed. The root node is the
 * cloud-wide coarse sample: any channel above 255 there means the file really
 * does use the full 16-bit range, so all of its tiles shift by 8. Sampling per
 * node instead would leave a dark node unshifted beside a shifted bright
 * neighbour and band the render, which is the whole reason this is decided
 * once. A root that cannot be read, that holds no points, or that is simply
 * darker than the rest of the cloud falls back to no shift: shifting a
 * genuinely 8-bit cloud would crush every channel to zero, while leaving a
 * 16-bit cloud unshifted clips its channels to white (see `clipToByte`), washing out the cloud. The `reg-ui` HTTP tile
 * service samples by the same rule, so both transports hand the renderer
 * identical bytes wherever that sample is right, which is every cloud whose
 * root carries its brightest decade.
 *
 * The root node comes from the page the source already read at open, and the
 * points it decodes to are kept for the first read of the root tile, so the
 * sample costs no hierarchy read and no second decode of the node.
 */
const rgbShiftOf = (view: PointDataView): number => {
  const getR = view.getter("Red");
  const getG = view.getter("Green");
  const getB = view.getter("Blue");
  for (let i = 0; i < view.pointCount; i += 1) {
    if (getR(i) > 255 || getG(i) > 255 || getB(i) > 255) return 8;
  }
  return 0;
};

/**
 * A shifted channel narrowed to what a Uint8Array can hold.
 *
 * The asset-wide shift is a sample, and a sample can miss. A dark root over a
 * 16-bit cloud decides no shift, and then a deeper node's real channels arrive
 * far above 255. Storing those straight into the byte array would wrap them mod
 * 256, so a smooth 16-bit gradient lands as pseudo-random noise that reads as a
 * decoder bug rather than a too-bright cloud. Clipping keeps the miss legible
 * and the gradient monotonic.
 */
const clipToByte = (channel: number): number => (channel > 255 ? 255 : channel);

/** Where one node's compressed points sit in the file. */
export type CopcNodeEntry = Hierarchy.Node;

/**
 * What decoding a node takes besides its entry: the file's header and the
 * asset-wide RGB shift. Both are fixed once a source has opened and both are
 * plain data, so a source can hand them to decoders in other workers.
 */
export type CopcDecodeState = {
  readonly copc: Copc;
  readonly rgbShift: number;
};

/** A COPC TileSource that can equip decoders elsewhere to read its tiles. */
export type CopcTileSource = TileSource & {
  readonly decodeState: CopcDecodeState;
  /** The entry of a node that a hierarchy read of this source described. */
  entry(key: VoxelKey): CopcNodeEntry | undefined;
  /** Location of a child page already discovered in this file. */
  page(lookupKey: VoxelKey): CopcPageEntry | undefined;
};

export type CopcPageEntry = Hierarchy.Page;

type HierarchyChunk = Readonly<{
  infos: NodeInfo[];
  nodes: readonly (readonly [string, CopcNodeEntry])[];
  pages: readonly (readonly [string, CopcPageEntry])[];
}>;

/** List point nodes first, then placeholders for pages still to load. */
export const describeCopcHierarchyPage = (
  pointCloud: Copc,
  branchData: Hierarchy.Subtree,
): HierarchyChunk => {
  const rootCube = rootCubeOf(pointCloud);
  const geometry = (id: string) => {
    const key = keyFromString(id);
    return {
      key,
      bounds: nodeBounds(rootCube, key),
      spacing: pointSpacing(pointCloud.info.spacing, key.level),
    };
  };
  const tileInfo: NodeInfo[] = [];
  const treeNodes: (readonly [string, CopcNodeEntry])[] = [];
  const pageList: (readonly [string, CopcPageEntry])[] = [];
  for (const [id, node] of Object.entries(branchData.nodes)) {
    if (!node) continue;
    treeNodes.push([id, node]);
    tileInfo.push({ ...geometry(id), pointCount: node.pointCount });
  }
  for (const [id, page] of Object.entries(branchData.pages)) {
    if (!page) continue;
    pageList.push([id, page]);
    tileInfo.push({ ...geometry(id), pointCount: 0, pageRef: true });
  }
  return { infos: tileInfo, nodes: treeNodes, pages: pageList };
};

export const readCopcHierarchyPage = async (
  readValue: RangeGetter,
  { pageOffset, pageLength }: CopcPageEntry,
  abortSignal?: AbortSignal,
): Promise<Hierarchy.Subtree> => {
  abortSignal?.throwIfAborted();
  const bytes = await readValue(
    pageOffset,
    pageOffset + pageLength,
    abortSignal,
  );
  abortSignal?.throwIfAborted();
  return Hierarchy.parse(bytes);
};

type LazPerf = CopcTileSourceOptions["lazPerf"];

const rangeGetterOf = (source: string | RangeGetter): RangeGetter =>
  typeof source === "string" ? httpRangeGetter(source) : source;

/** The octree's enclosing cube, which node keys subdivide. */
const rootCubeOf = (copc: Copc) => {
  const [minX, minY, minZ, maxX] = copc.info.cube;
  const halfSize = (maxX - minX) / 2;
  return {
    center: [minX + halfSize, minY + halfSize, minZ + halfSize] as const,
    halfSize,
  };
};

/**
 * One node's points, tile-local against its cube centre and in progressive
 * order. `decoded` is a view of the node already read, used in place of
 * reading it again.
 */
const readTile = async (
  getter: RangeGetter,
  { copc, rgbShift }: CopcDecodeState,
  lazPerf: LazPerf,
  key: VoxelKey,
  entry: CopcNodeEntry,
  signal: AbortSignal | undefined,
  decoded: PointDataView | null = null,
): Promise<TileData> => {
  signal?.throwIfAborted();
  const view =
    decoded ??
    (await Copc.loadPointDataView(
      abortableGetter(getter, signal),
      copc,
      entry,
      { lazPerf },
    ));
  signal?.throwIfAborted();

  const pointCount = view.pointCount;
  const { center: origin } = nodeCube(rootCubeOf(copc), key);
  const getX = view.getter("X");
  const getY = view.getter("Y");
  const getZ = view.getter("Z");

  const hasRgb = RGB_POINT_FORMATS.has(copc.header.pointDataRecordFormat);
  const positions = new Float32Array(pointCount * 3);
  // The asset-wide shift is already known, so channels land in their final
  // 8-bit form without an intermediate 16-bit copy of the whole tile.
  const rgb = hasRgb ? new Uint8Array(pointCount * 3) : undefined;
  const getR = hasRgb ? view.getter("Red") : null;
  const getG = hasRgb ? view.getter("Green") : null;
  const getB = hasRgb ? view.getter("Blue") : null;

  const [ox, oy, oz] = origin;
  for (let i = 0, o = 0; i < pointCount; i += 1, o += 3) {
    if (signal !== undefined && i % ABORT_CHECK_STRIDE === 0) {
      signal.throwIfAborted();
    }
    positions[o] = getX(i) - ox;
    positions[o + 1] = getY(i) - oy;
    positions[o + 2] = getZ(i) - oz;
    if (rgb !== undefined) {
      rgb[o] = clipToByte(getR!(i) >> rgbShift);
      rgb[o + 1] = clipToByte(getG!(i) >> rgbShift);
      rgb[o + 2] = clipToByte(getB!(i) >> rgbShift);
    }
  }

  return orderTileForProgressiveDrawing(
    { origin, positions, rgb, pointCount },
    keyToString(key),
  );
};

/** COPC sources resolve their metadata asynchronously (header + info VLR). */
export const createCopcTileSource = async (
  options: CopcTileSourceOptions,
): Promise<CopcTileSource> => {
  const getter = rangeGetterOf(options.source);

  const pointCloud = await openCopc(getter);
  const metadata: TileSourceMetadata = {
    pointCount: pointCloud.header.pointCount,
    // Use the LAS data extent when the header supplies it. The octree's
    // enclosing cube can place the center far above a wide, flat survey.
    bounds: headerBounds(pointCloud.header),
  };

  const nodeMap = new Map<string, Hierarchy.Node>();
  const pageMap = new Map<string, Hierarchy.Page>();

  const describeSubtree = (subtree: Hierarchy.Subtree): NodeInfo[] => {
    const storagePage = describeCopcHierarchyPage(pointCloud, subtree);
    for (const [lookupKey, node] of storagePage.nodes)
      nodeMap.set(lookupKey, node);
    for (const [lookupKey, subPage] of storagePage.pages)
      pageMap.set(lookupKey, subPage);
    return storagePage.infos;
  };

  /**
   * The root page's entries, read at open and kept for the source's life.
   *
   * Only the root page, and only because it is the one page with several
   * readers at open: the RGB sample below needs the root node's byte range, a
   * host framing the scene reads the hierarchy, and the controller bootstraps
   * from it. Without this each of them pays for the same range read. Deeper
   * pages are read once each by the controller, which tracks what it holds, so
   * caching them would grow with the octree and buy nothing.
   */
  const rootKeyString = keyToString(ROOT_KEY);
  const rootPageInfos = describeSubtree(
    await Copc.loadHierarchyPage(getter, pointCloud.info.rootHierarchyPage),
  );

  const hasRgb = RGB_POINT_FORMATS.has(pointCloud.header.pointDataRecordFormat);
  /**
   * The root node's decoded points, held from the RGB sample until the first
   * read of the root tile takes them.
   *
   * The sample has to decode that node, and the controller's very first tile
   * request is for the same one, so without this a coloured cloud decodes its
   * root twice before drawing anything. Released on use; only a source whose
   * root is never drawn keeps it, and that node is the smallest in the file.
   */
  let rootView: PointDataView | null = null;
  let rgbShift = 0;
  const rootNode = nodeMap.get(rootKeyString);
  if (hasRgb && rootNode !== undefined && rootNode.pointCount > 0) {
    try {
      rootView = await Copc.loadPointDataView(getter, pointCloud, rootNode, {
        lazPerf: options.lazPerf,
      });
      rgbShift = rgbShiftOf(rootView);
    } catch (error) {
      // Fall back to no shift, for the reason `rgbShiftOf` gives above.
      console.warn(
        "tiled-vtkjs: could not sample root-node RGB, assuming 8-bit channels",
        error,
      );
      rootView = null;
    }
  }

  const decodeState: CopcDecodeState = { copc: pointCloud, rgbShift };

  return {
    metadata: () => metadata,
    decodeState,
    entry: (key) => nodeMap.get(keyToString(key)),
    page: (lookupKey) => pageMap.get(keyToString(lookupKey)),

    async nodes(key: VoxelKey, opts?: LoadOptions): Promise<NodeInfo[]> {
      const keyString = keyToString(key);
      const signal = opts?.signal;
      signal?.throwIfAborted();

      // A copy, so every caller owns the array it was handed even though the
      // root page's entries are shared.
      if (keyString === rootKeyString) return [...rootPageInfos];

      const page = pageMap.get(keyString);
      if (page === undefined) {
        throw new Error(`No hierarchy page rooted at ${keyString}`);
      }

      return describeSubtree(await readCopcHierarchyPage(getter, page, signal));
    },

    async loadTile(key: VoxelKey, opts?: LoadOptions): Promise<TileData> {
      const keyString = keyToString(key);
      const node = nodeMap.get(keyString);
      if (node === undefined) {
        throw new Error(`Hierarchy not loaded for node ${keyString}`);
      }
      opts?.signal?.throwIfAborted();
      opts?.memory?.resize(
        Math.max(
          opts.memory.bytes(),
          node.pointCount * (pointCloud.header.pointDataRecordLength + 30) +
            node.pointDataLength * 2,
        ),
      );
      const decoded = keyString === rootKeyString ? rootView : null;
      if (decoded !== null) rootView = null;
      return readTile(
        getter,
        decodeState,
        options.lazPerf,
        key,
        node,
        opts?.signal,
        decoded,
      );
    },
  };
};

/** Decode an already fetched node using the source header and color scale. */
export const decodeCopcTile = (
  state: CopcDecodeState,
  lazPerf: LazPerf,
  key: VoxelKey,
  entry: CopcNodeEntry,
  bytes: ArrayBuffer,
  signal?: AbortSignal,
): Promise<TileData> =>
  readTile(
    async () => new Uint8Array(bytes),
    state,
    lazPerf,
    key,
    entry,
    signal,
  );

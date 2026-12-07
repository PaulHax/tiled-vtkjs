/** Pure camera-driven traversal for explicit and implicit REPLACE hierarchies. */

import type { Bounds } from "../core/geometry";
import type { Plane } from "../core/sceneCamera";
import {
  prepareSelectionCamera,
  type PreparedSelectionCamera,
  type SelectionCamera,
} from "../core/selectionCamera";
import {
  IDENTITY,
  multiply,
  transformPoint,
  transformVector,
} from "../core/mat4";
import {
  encloseTilesetVolume,
  substituteImplicitTemplate,
  type ImplicitTileAddress,
  type TilesetBoundingVolume,
  type TilesetBox,
  type TilesetImplicitTiling,
  type TilesetTile,
} from "./tilesetSource";
import {
  quadtreeMortonIndex,
  subtreeTileIndex,
  type ParsedSubtree,
} from "./subtree";
import type {
  ContentQueueEntrySnapshot,
  TileContentRequest,
} from "./contentQueue";
import type { GeometricErrorScale } from "./memberTypes";

/** Immutable implicit-hierarchy state sampled at the start of one pass. */
export type SubtreeHierarchyState = {
  readonly revision: string;
  readonly configGeneration: number;
  readonly entries: readonly ContentQueueEntrySnapshot[];
  readonly subtreeById: ReadonlyMap<string, ParsedSubtree>;
};

export type TileReadiness =
  | "unloaded"
  | "loading"
  | "decoded"
  | "submitted"
  | "failed";

export type PresentedTileCoverage = {
  readonly held: ReadonlySet<string>;
  accepts(ids: readonly string[]): boolean;
};

export type TilesetTraversalOptions = {
  readonly root: TilesetTile;
  readonly camera: SelectionCamera;
  /** The finest threshold configured for this member. */
  readonly maximumScreenSpaceErrorPx: number;
  /** Normalized allocation; the threshold relaxes by `1 / max(q, 0.05)`. */
  readonly qualityFraction?: number;
  /** Caller-owned anchor × tileset-to-scene transform. */
  readonly modelMatrix?: readonly number[];
  /** Maximum-axis 3D Tiles convention, or local XY for terrain-derived error. */
  readonly geometricErrorScale?: GeometricErrorScale;
  readonly readiness: (tileId: string) => TileReadiness;
  /** Physical publication when it follows logical admission asynchronously. */
  readonly presented?: (tileId: string) => boolean;
  /** Still-admitted published detail and the policy for a regional cut. */
  readonly presentedCoverage?: PresentedTileCoverage;
  /**
   * Whether a contentful tile may still be refined past, default true.
   *
   * Answers "is there any point asking for this tile's children", which is a
   * different question from whether they have arrived. A caller that knows a
   * tile's replacement set can never be drawn — it does not fit the memory
   * allowance — says so here, and the tile is selected as the frontier instead
   * of being refined past into content that will be requested forever.
   */
  readonly refinable?: (tileId: string) => boolean;
  /** Skip this content representation and seek coverage below it. */
  readonly unavailable?: (tileId: string) => boolean;
  /** Immutable hierarchy state sampled at the beginning of this pass. */
  readonly subtrees?: SubtreeHierarchyState | null;
};

export type TilesetTraversalResult = {
  /** Finest camera-selected content, excluding ancestors held for readiness. */
  readonly desiredTileIds: readonly string[];
  /** Content that should be available: desired tiles plus required fallbacks. */
  readonly requestedTileIds: readonly string[];
  /** Submitted draw set with REPLACE fallback applied. */
  readonly drawnTileIds: readonly string[];
  readonly recoveringCoverage: boolean;
  readonly effectiveScreenSpaceErrorPx: number;
  /**
   * Screen-space error of the root's own content, before refinement.
   *
   * This is the member's demand in the one unit that is comparable across
   * formats: how wrong the coarsest thing it can draw currently looks. Zero
   * when the root is culled.
   */
  readonly rootScreenSpaceErrorPx: number;
  /** Visible unknown boundaries. The member owns fetching and retry policy. */
  readonly neededSubtreeRequests: readonly TileContentRequest[];
  /** Explicit source tiles plus implicit tiles materialized for this pass. */
  readonly tileById: ReadonlyMap<string, TilesetTile>;
};

type Vec3 = readonly [number, number, number];

type WorldBox = {
  readonly center: Vec3;
  readonly axes: readonly [Vec3, Vec3, Vec3];
  readonly radius: Vec3;
  readonly faces: readonly { normal: Vec3; radius: number }[];
  readonly sphere: boolean;
};

type TilePlacement = {
  transform: readonly number[];
  bounds: WorldBox;
};

const worldBox = (
  box: TilesetBox,
  matrix: readonly number[],
  sphere = false,
): WorldBox => {
  const h = box.halfAxes;
  const axes: [Vec3, Vec3, Vec3] = [
    transformVector(matrix, [h[0], h[1], h[2]]),
    transformVector(matrix, [h[3], h[4], h[5]]),
    transformVector(matrix, [h[6], h[7], h[8]]),
  ];
  const extent = (axis: number) => {
    const values = [axes[0][axis]!, axes[1][axis]!, axes[2][axis]!] as const;
    return sphere
      ? Math.hypot(...values)
      : Math.abs(values[0]) + Math.abs(values[1]) + Math.abs(values[2]);
  };
  const faces = [];
  for (let i = 0; !sphere && i < 3; i++) {
    const a = axes[(i + 1) % 3]!,
      b = axes[(i + 2) % 3]!;
    const x = a[1] * b[2] - a[2] * b[1],
      y = a[2] * b[0] - a[0] * b[2],
      z = a[0] * b[1] - a[1] * b[0];
    // Axis-aligned faces are already included in the world AABB.
    if (Number(x !== 0) + Number(y !== 0) + Number(z !== 0) < 2) continue;
    const length = Math.hypot(x, y, z);
    if (!Number.isFinite(length)) continue;
    const normal: Vec3 = [x / length, y / length, z / length];
    const radius = axes.reduce(
      (sum, axis) => sum + Math.abs(dot(normal, axis)),
      0,
    );
    faces.push({ normal, radius });
  }
  return {
    center: transformPoint(matrix, box.center),
    axes,
    radius: [extent(0), extent(1), extent(2)],
    faces,
    sphere,
  };
};

const worldVolume = (
  volume: TilesetBoundingVolume,
  transform: readonly number[],
  model: readonly number[],
): WorldBox => {
  // Regions are already global. Only the scene's placement applies.
  return worldBox(
    encloseTilesetVolume(volume),
    "region" in volume ? model : transform,
    "radius" in volume,
  );
};

export const tilesetRootBounds = (
  root: TilesetTile,
  model: readonly number[],
): Bounds => {
  const {
    center: [x, y, z],
    radius: [dx, dy, dz],
  } = worldVolume(root.boundingVolume, multiply(model, root.transform), model);
  return { min: [x - dx, y - dy, z - dz], max: [x + dx, y + dy, z + dz] };
};

const dot = (left: Vec3, right: Vec3): number =>
  left[0] * right[0] + left[1] * right[1] + left[2] * right[2];

const projectionRadius = (box: WorldBox, axis: Vec3) => {
  const x = dot(axis, box.axes[0]);
  const y = dot(axis, box.axes[1]);
  const z = dot(axis, box.axes[2]);
  return box.sphere
    ? Math.hypot(x, y, z)
    : Math.abs(x) + Math.abs(y) + Math.abs(z);
};

const boxIntersectsFrustum = (
  box: WorldBox,
  planes: readonly Plane[],
): boolean => {
  for (const plane of planes) {
    const radius = projectionRadius(box, plane.normal);
    if (dot(plane.normal, box.center) + plane.d + radius < 0) return false;
  }
  return true;
};

const boxDistance = (box: WorldBox, point: Vec3): number => {
  const x = point[0] - box.center[0],
    y = point[1] - box.center[1],
    z = point[2] - box.center[2];
  let distance = Math.hypot(
    Math.max(Math.abs(x) - box.radius[0], 0),
    Math.max(Math.abs(y) - box.radius[1], 0),
    Math.max(Math.abs(z) - box.radius[2], 0),
  );
  // Both the AABB distance and each face clearance bound the distance
  // from below, including for nonuniformly scaled and sheared tiles.
  for (const { normal, radius } of box.faces) {
    distance = Math.max(
      distance,
      Math.abs(x * normal[0] + y * normal[1] + z * normal[2]) - radius,
    );
  }
  return distance;
};

const maximumScale = (matrix: readonly number[]): number =>
  Math.max(
    Math.hypot(matrix[0]!, matrix[1]!, matrix[2]!),
    Math.hypot(matrix[4]!, matrix[5]!, matrix[6]!),
    Math.hypot(matrix[8]!, matrix[9]!, matrix[10]!),
  );

const horizontalScale = (matrix: readonly number[]): number =>
  Math.max(
    Math.hypot(matrix[0]!, matrix[1]!, matrix[2]!),
    Math.hypot(matrix[4]!, matrix[5]!, matrix[6]!),
  );

const screenSpaceError = (
  tile: TilesetTile,
  matrix: readonly number[],
  box: WorldBox,
  view: PreparedSelectionCamera,
  errorScale: GeometricErrorScale,
): number => {
  const scale =
    errorScale === "horizontal"
      ? horizontalScale(matrix)
      : maximumScale(matrix);
  return view.screenSpaceError(
    tile.geometricError * scale,
    boxDistance(box, view.position),
  );
};

type VisitResult = {
  readonly visible: boolean;
  readonly coverageSubmitted: boolean;
  readonly coveragePresented: boolean;
  readonly recoveringCoverage?: boolean;
  /** False when complete coverage requires an excluded representation. */
  readonly coveragePossible: boolean;
  readonly desired: string[];
  readonly requested: string[];
  readonly drawn: string[];
};

type MaterializedHierarchy = {
  readonly root: TilesetTile;
  readonly tileById: ReadonlyMap<string, TilesetTile>;
  readonly subtreeRequestByTileId: ReadonlyMap<string, TileContentRequest>;
  readonly unknownRequestByTileId: ReadonlyMap<string, TileContentRequest>;
};

const implicitTileId = (address: ImplicitTileAddress): string => {
  if (address.level === 0) return "root";
  const parts = ["root"];
  for (let bit = address.level - 1; bit >= 0; bit -= 1) {
    parts.push(String(((address.x >> bit) & 1) + 2 * ((address.y >> bit) & 1)));
  }
  return parts.join("/");
};

const childAddress = (
  parent: ImplicitTileAddress,
  quadrant: number,
): ImplicitTileAddress =>
  Object.freeze({
    level: parent.level + 1,
    x: parent.x * 2 + (quadrant & 1),
    y: parent.y * 2 + ((quadrant >> 1) & 1),
  });

const implicitRequest = (
  descriptor: TilesetImplicitTiling,
  address: ImplicitTileAddress,
): TileContentRequest =>
  Object.freeze({
    id: `subtree/${address.level}/${address.x}/${address.y}`,
    url: substituteImplicitTemplate(descriptor.subtreeUrlTemplate, address),
  });

const implicitContent = (
  descriptor: TilesetImplicitTiling,
  address: ImplicitTileAddress,
): { readonly contentUri: string; readonly contentUrl: string } =>
  Object.freeze({
    contentUri: substituteImplicitTemplate(
      descriptor.contentUriTemplate,
      address,
    ),
    contentUrl: substituteImplicitTemplate(
      descriptor.contentUrlTemplate,
      address,
    ),
  });

const explicitHierarchy = (root: TilesetTile): MaterializedHierarchy => {
  const tileById = new Map<string, TilesetTile>();
  const collect = (tile: TilesetTile): void => {
    tileById.set(tile.id, tile);
    for (const child of tile.children) collect(child);
  };
  collect(root);
  return {
    root,
    tileById,
    subtreeRequestByTileId: new Map(),
    unknownRequestByTileId: new Map(),
  };
};

export const implicitHierarchy = (
  documentRoot: TilesetTile,
  snapshot: SubtreeHierarchyState | null | undefined,
): MaterializedHierarchy => {
  const descriptor = documentRoot.implicitTiling!;
  const tileById = new Map<string, TilesetTile>();
  const subtreeRequestByTileId = new Map<string, TileContentRequest>();
  const unknownRequestByTileId = new Map<string, TileContentRequest>();
  const entryById = new Map(
    snapshot?.entries.map((entry) => [entry.id, entry]) ?? [],
  );

  const proxy = (
    address: ImplicitTileAddress,
    boundingVolume: TilesetBoundingVolume,
  ): TilesetTile => {
    const id = implicitTileId(address);
    unknownRequestByTileId.set(id, implicitRequest(descriptor, address));
    const tile = Object.freeze({
      id,
      geometricError: documentRoot.geometricError / 2 ** address.level,
      boundingVolume,
      transform: address.level === 0 ? documentRoot.transform : IDENTITY,
      worldTransform: documentRoot.worldTransform,
      children: Object.freeze([]),
      implicitAddress: address,
    });
    tileById.set(id, tile);
    return tile;
  };

  const buildSubtree = (
    subtreeRoot: ImplicitTileAddress,
    fallbackBounds: TilesetBoundingVolume,
  ): TilesetTile => {
    const request = implicitRequest(descriptor, subtreeRoot);
    const parsed = snapshot?.subtreeById.get(request.id);
    if (!parsed) return proxy(subtreeRoot, fallbackBounds);

    const buildTile = (
      localLevel: number,
      localX: number,
      localY: number,
      address: ImplicitTileAddress,
    ): TilesetTile => {
      const tileIndex = subtreeTileIndex(localLevel, localX, localY);
      // parseSubtree gives every available tile its metadata bounds.
      const bounds = parsed.tileBoundingBoxes[tileIndex]!;
      const children: TilesetTile[] = [];
      if (address.level + 1 < descriptor.availableLevels) {
        if (localLevel + 1 < descriptor.subtreeLevels) {
          for (let quadrant = 0; quadrant < 4; quadrant += 1) {
            const childLocalX = localX * 2 + (quadrant & 1);
            const childLocalY = localY * 2 + ((quadrant >> 1) & 1);
            const childIndex = subtreeTileIndex(
              localLevel + 1,
              childLocalX,
              childLocalY,
            );
            if (!parsed.tileAvailability.isAvailable(childIndex)) continue;
            children.push(
              buildTile(
                localLevel + 1,
                childLocalX,
                childLocalY,
                childAddress(address, quadrant),
              ),
            );
          }
        } else {
          for (let quadrant = 0; quadrant < 4; quadrant += 1) {
            const childLocalX = localX * 2 + (quadrant & 1);
            const childLocalY = localY * 2 + ((quadrant >> 1) & 1);
            const childIndex = quadtreeMortonIndex(
              descriptor.subtreeLevels,
              childLocalX,
              childLocalY,
            );
            if (!parsed.childSubtreeAvailability.isAvailable(childIndex))
              continue;
            const nextAddress = childAddress(address, quadrant);
            children.push(buildSubtree(nextAddress, bounds));
          }
        }
      }
      const content = parsed.contentAvailability.isAvailable(tileIndex)
        ? implicitContent(descriptor, address)
        : undefined;
      const id = implicitTileId(address);
      const tile: TilesetTile = Object.freeze({
        id,
        geometricError: documentRoot.geometricError / 2 ** address.level,
        boundingVolume: bounds,
        transform: address.level === 0 ? documentRoot.transform : IDENTITY,
        worldTransform: documentRoot.worldTransform,
        ...content,
        children: Object.freeze(children),
        implicitAddress: address,
        ...(address.level === 0 ? { implicitTiling: descriptor } : {}),
      });
      subtreeRequestByTileId.set(id, request);
      tileById.set(id, tile);
      return tile;
    };

    // A failed selected entry remains an unknown boundary and is deliberately
    // not converted to empty availability.
    if (
      ["failed", "blocked"].includes(entryById.get(request.id)?.status ?? "")
    ) {
      return proxy(subtreeRoot, fallbackBounds);
    }
    return buildTile(0, 0, 0, subtreeRoot);
  };

  const rootAddress = Object.freeze({ level: 0, x: 0, y: 0 });
  return {
    root: buildSubtree(rootAddress, documentRoot.boundingVolume),
    tileById,
    subtreeRequestByTileId,
    unknownRequestByTileId,
  };
};

const hasContent = (tile: TilesetTile): boolean =>
  tile.contentUrl !== undefined;

export const sameSubtreeHierarchy = (
  left: SubtreeHierarchyState | null | undefined,
  right: SubtreeHierarchyState | null | undefined,
): boolean => {
  if (left === right) return true;
  if (
    !left ||
    !right ||
    left.revision !== right.revision ||
    left.configGeneration !== right.configGeneration ||
    left.subtreeById.size !== right.subtreeById.size
  )
    return false;
  for (const [id, subtree] of left.subtreeById) {
    if (right.subtreeById.get(id) !== subtree) return false;
  }
  const failed = (snapshot: SubtreeHierarchyState) =>
    new Set(
      snapshot.entries
        .filter(
          (entry) => entry.status === "failed" || entry.status === "blocked",
        )
        .map((entry) => entry.id),
    );
  const a = failed(left),
    b = failed(right);
  return a.size === b.size && [...a].every((id) => b.has(id));
};

/** Per-member cache of one hierarchy, bounded by the current subtree store.
 * Camera, readiness and quality are still evaluated on every traversal.
 */
export const createTilesetTraversal = () => {
  let root: TilesetTile | undefined;
  let snapshot: SubtreeHierarchyState | null | undefined;
  let hierarchy: MaterializedHierarchy | undefined;
  let modelMatrix: readonly number[] | undefined;
  const placements = new Map<TilesetTile, TilePlacement>();
  return (options: TilesetTraversalOptions): TilesetTraversalResult => {
    if (
      root !== options.root ||
      !sameSubtreeHierarchy(snapshot, options.subtrees)
    ) {
      hierarchy = undefined;
      placements.clear();
    }
    const nextMatrix = options.modelMatrix ?? IDENTITY;
    if (
      !modelMatrix ||
      nextMatrix.some((value, i) => value !== modelMatrix![i])
    ) {
      modelMatrix = Array.from(nextMatrix);
      placements.clear();
    }
    root = options.root;
    snapshot = options.subtrees;
    hierarchy ??= root.implicitTiling
      ? implicitHierarchy(root, snapshot)
      : explicitHierarchy(root);
    return traverseHierarchy(options, hierarchy, placements);
  };
};

const traverseHierarchy = (
  options: TilesetTraversalOptions,
  hierarchy: MaterializedHierarchy,
  placements: Map<TilesetTile, TilePlacement>,
): TilesetTraversalResult => {
  if (
    !Number.isFinite(options.maximumScreenSpaceErrorPx) ||
    options.maximumScreenSpaceErrorPx <= 0
  ) {
    throw new RangeError("maximumScreenSpaceErrorPx must be finite and > 0");
  }
  const quality = options.qualityFraction ?? 1;
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new RangeError("qualityFraction must be finite and in [0, 1]");
  }
  const errorScale = options.geometricErrorScale ?? "maximum";
  if (errorScale !== "maximum" && errorScale !== "horizontal") {
    throw new RangeError(
      "geometricErrorScale must be 'maximum' or 'horizontal'",
    );
  }
  const effective = options.maximumScreenSpaceErrorPx / Math.max(quality, 0.05);
  const view = prepareSelectionCamera(options.camera);
  const neededSubtrees = new Map<string, TileContentRequest>();

  const hasSubmittedDescendant = (tile: TilesetTile): boolean =>
    tile.children.some(
      (child) =>
        (hasContent(child) && options.readiness(child.id) === "submitted") ||
        hasSubmittedDescendant(child),
    );

  // The two planes through the image center conservatively bound its ray.
  const spansScreenCenter = (box: WorldBox) =>
    view.centerPlanes.every(
      ({ normal, d }) =>
        Math.abs(dot(normal, box.center) + d) <= projectionRadius(box, normal),
    );
  type Region = {
    readonly needsFallback: boolean;
    readonly error: number;
    readonly offset: number;
    readonly centered: boolean;
  };
  type RequestOrder = {
    readonly depth: number;
    readonly offset: number;
    readonly coveredRegion: Region | undefined;
    readonly parentAtCenter: boolean;
    centerError: number;
  };
  const requestOrder = new Map<string, RequestOrder>();

  const placementFor = (
    tile: TilesetTile,
    parentTransform: readonly number[],
  ): TilePlacement => {
    let placement = placements.get(tile);
    if (!placement) {
      const transform = multiply(parentTransform, tile.transform);
      placement = {
        transform,
        bounds: worldVolume(
          tile.boundingVolume,
          transform,
          options.modelMatrix ?? IDENTITY,
        ),
      };
      placements.set(tile, placement);
    }
    return placement;
  };

  const visit = (
    tile: TilesetTile,
    parentTransform: readonly number[],
    depth: number,
    coveredRegion?: Region,
    retainSubmitted = false,
    parentAtCenter = true,
  ): VisitResult => {
    const placement = placementFor(tile, parentTransform);
    const { transform: accumulated, bounds } = placement;
    if (!boxIntersectsFrustum(bounds, view.planes)) {
      return {
        visible: false,
        coverageSubmitted: true,
        coveragePresented: true,
        coveragePossible: true,
        desired: [],
        requested: [],
        drawn: [],
      };
    }
    const offset = view.centerRayOffset(bounds.center);
    const centered =
      (tile.children.length > 0 || !!coveredRegion) &&
      spansScreenCenter(bounds);
    requestOrder.set(tile.id, {
      depth,
      offset,
      coveredRegion,
      parentAtCenter,
      centerError:
        !retainSubmitted && centered ? (coveredRegion?.error ?? 0) : 0,
    });
    const ownPresented = options.presented?.(tile.id) ?? false;
    const covered = !!coveredRegion || ownPresented;

    const subtreeRequest = hierarchy.subtreeRequestByTileId.get(tile.id);
    if (subtreeRequest && !retainSubmitted)
      neededSubtrees.set(subtreeRequest.id, subtreeRequest);
    const unknownRequest = hierarchy.unknownRequestByTileId.get(tile.id);
    if (unknownRequest) {
      if (!retainSubmitted)
        neededSubtrees.set(unknownRequest.id, unknownRequest);
      const submitted = options.readiness(tile.id) === "submitted";
      return {
        visible: true,
        coverageSubmitted: submitted,
        coveragePresented: covered,
        coveragePossible: true,
        desired: [],
        requested: submitted ? [tile.id] : [],
        drawn: submitted ? [tile.id] : [],
      };
    }

    const authoredContent = hasContent(tile);
    const available = !options.unavailable?.(tile.id);
    const state = authoredContent ? options.readiness(tile.id) : undefined;
    const submitted = state === "submitted";
    const contentful = authoredContent && (available || submitted);
    // Contentless tiles are hierarchy nodes, not drawable levels of detail.
    // Their descendants remain reachable regardless of the node's own SSE, and
    // regardless of `refinable` — such a node has no content of its own to
    // stand as a frontier, so refusing to descend would draw nothing at all.
    const error =
      tile.children.length > 0 && (ownPresented || contentful)
        ? screenSpaceError(tile, accumulated, bounds, view, errorScale)
        : 0;
    let childRegion = coveredRegion;
    if (ownPresented)
      childRegion = { error, offset, centered, needsFallback: true };
    else if (coveredRegion?.needsFallback && contentful && state !== "failed")
      childRegion = { ...coveredRegion, needsFallback: false };
    const refine =
      tile.children.length > 0 &&
      (retainSubmitted
        ? !submitted
        : !contentful ||
          (error > effective && (options.refinable?.(tile.id) ?? true)));
    const childResults = refine
      ? tile.children.map((child) =>
          visit(
            child,
            accumulated,
            depth + 1,
            childRegion,
            retainSubmitted,
            centered,
          ),
        )
      : [];
    const visibleChildren = childResults.filter((child) => child.visible);

    if (
      !refine ||
      visibleChildren.length === 0 ||
      (!retainSubmitted &&
        contentful &&
        visibleChildren.some((child) => !child.coveragePossible))
    ) {
      if (!contentful) {
        return {
          visible: true,
          // A contentless leaf (or a hierarchy branch whose descendants are
          // all culled) has no draw obligation of its own.
          coverageSubmitted: !authoredContent,
          coveragePresented: covered || !authoredContent,
          coveragePossible: !authoredContent,
          desired: [],
          requested: [],
          drawn: [],
        };
      }
      // A coarse tile still loading can use finer coverage already on the
      // renderer. Intermediate levels may have been retired after refinement.
      const fallbacks =
        !retainSubmitted && !submitted && hasSubmittedDescendant(tile)
          ? tile.children.map((child) =>
              visit(child, accumulated, depth + 1, childRegion, true, centered),
            )
          : [];
      const visibleFallbacks = fallbacks.filter((child) => child.visible);
      return {
        visible: true,
        coverageSubmitted:
          submitted ||
          (visibleFallbacks.length > 0 &&
            visibleFallbacks.every((child) => child.coverageSubmitted)),
        coveragePossible: true,
        coveragePresented:
          covered ||
          (visibleFallbacks.length > 0 &&
            visibleFallbacks.every((child) => child.coveragePresented)),
        recoveringCoverage: visibleFallbacks.some(
          (child) => child.recoveringCoverage,
        ),
        desired: retainSubmitted ? [] : [tile.id],
        requested: [
          ...(!retainSubmitted || submitted ? [tile.id] : []),
          ...fallbacks.flatMap((child) => child.requested),
        ],
        drawn: submitted
          ? [tile.id]
          : fallbacks.flatMap((child) => child.drawn),
      };
    }

    const desired = visibleChildren.flatMap((child) => child.desired);
    const coveragePresented =
      covered || visibleChildren.every((child) => child.coveragePresented);
    const recoveringCoverage = Boolean(
      options.presented && submitted && !coveragePresented,
    );
    if (visibleChildren.every((child) => child.coverageSubmitted)) {
      const childDrawn = visibleChildren.flatMap((child) => child.drawn);
      // A complete child frontier can preserve detail already on screen while
      // the adapter publishes the newly visible siblings.
      const restoreParent =
        recoveringCoverage && !childDrawn.some((id) => options.presented?.(id));
      return {
        visible: true,
        coverageSubmitted: true,
        coveragePossible: true,
        coveragePresented,
        recoveringCoverage:
          recoveringCoverage ||
          visibleChildren.some((child) => child.recoveringCoverage),
        desired,
        requested: [
          ...(recoveringCoverage ? [tile.id] : []),
          ...visibleChildren.flatMap((child) => child.requested),
        ],
        drawn: restoreParent ? [tile.id] : childDrawn,
      };
    }

    // Behind displayed coverage, load one fallback level and the desired
    // descendants. Other missing intermediate levels need no payload yet.
    const needsFallback =
      submitted || !coveredRegion || coveredRegion.needsFallback;
    return {
      visible: true,
      coverageSubmitted: submitted,
      coveragePresented,
      recoveringCoverage: visibleChildren.some(
        (child) => child.recoveringCoverage,
      ),
      coveragePossible:
        contentful || visibleChildren.every((child) => child.coveragePossible),
      desired,
      requested: [
        ...(contentful && !retainSubmitted && needsFallback ? [tile.id] : []),
        ...visibleChildren.flatMap((child) => child.requested),
      ],
      // Never partially replace a submitted parent. If it has not arrived yet,
      // any submitted descendants are still useful while initial coverage loads.
      drawn: submitted
        ? [tile.id]
        : visibleChildren.flatMap((child) => child.drawn),
    };
  };

  const retainPresentedDetail = (result: VisitResult): string[] => {
    const coverage = options.presentedCoverage;
    if (!coverage) return result.drawn;
    const drawn = new Set(result.drawn);
    const retained = new Set<string>();
    const ancestors = new Set<string>();
    for (const id of result.desired) {
      if (
        drawn.has(id) ||
        !coverage.held.has(id) ||
        options.readiness(id) !== "submitted"
      )
        continue;
      retained.add(id);
      for (let parent = id; parent.includes("/");) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        ancestors.add(parent);
      }
    }
    if (!result.drawn.some((id) => ancestors.has(id))) return result.drawn;

    // Null represents a genuinely uncovered visible branch. An empty cut
    // represents a culled branch or a contentless node with no draw obligation.
    const readyCut = (
      tile: TilesetTile,
      parentTransform: readonly number[],
    ): string[] | null => {
      const { transform, bounds } = placementFor(tile, parentTransform);
      if (!boxIntersectsFrustum(bounds, view.planes)) return [];
      const contentful = hasContent(tile);
      const submitted =
        contentful && options.readiness(tile.id) === "submitted";
      if (
        (contentful && options.refinable?.(tile.id) === false) ||
        hierarchy.unknownRequestByTileId.has(tile.id)
      )
        return submitted ? [tile.id] : null;
      if (submitted && !ancestors.has(tile.id)) return [tile.id];
      const children = readyChildren(tile, transform);
      if (children && (children.length || !contentful)) return children;
      return submitted ? [tile.id] : null;
    };
    const readyChildren = (
      tile: TilesetTile,
      transform: readonly number[],
    ): string[] | null => {
      const cut: string[] = [];
      for (const child of tile.children) {
        const ready = readyCut(child, transform);
        if (!ready) return null;
        cut.push(...ready);
      }
      return cut;
    };

    let changed = false;
    const regional = result.drawn.flatMap((id) => {
      if (!ancestors.has(id) || options.refinable?.(id) === false) return [id];
      const tile = hierarchy.tileById.get(id);
      const placement = tile && placements.get(tile);
      if (!tile || !placement || hierarchy.unknownRequestByTileId.has(id))
        return [id];
      const replacement = readyChildren(tile, placement.transform);
      if (!replacement?.some((child) => retained.has(child))) return [id];
      changed = true;
      return replacement;
    });
    return changed && coverage.accepts(regional) ? regional : result.drawn;
  };

  const rootParent = options.modelMatrix ?? IDENTITY;
  const result = visit(hierarchy.root, rootParent, 0);
  const drawn = retainPresentedDetail(result);
  if (hierarchy.subtreeRequestByTileId.size) {
    // A drawn fallback can cross loaded subtree boundaries that refinement
    // no longer visits. Keep its metadata reachable until coverage switches.
    const visited = new Set<string>();
    for (const id of drawn) {
      for (
        let ancestor = id;
        !visited.has(ancestor);
        ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"))
      ) {
        visited.add(ancestor);
        const request = hierarchy.subtreeRequestByTileId.get(ancestor);
        if (request) neededSubtrees.set(request.id, request);
        if (!ancestor.includes("/")) break;
      }
    }
  }

  // An eligible ancestor unlocks the same focused detail as its waiting leaf.
  for (const id of result.desired) {
    const order = requestOrder.get(id)!;
    if (!order.centerError || options.readiness(id) === "submitted") continue;
    for (let parent = id; parent.includes("/");) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      const dependency = requestOrder.get(parent);
      if (dependency)
        dependency.centerError = Math.max(
          dependency.centerError,
          order.centerError,
        );
    }
  }
  const requested = [...result.requested].sort((left, right) => {
    const a = requestOrder.get(left)!;
    const b = requestOrder.get(right)!;
    // Restore missing coverage first. Under displayed fallbacks, schedule
    // siblings together when their parent spans the center of the view.
    const aRegion = a.coveredRegion;
    const bRegion = b.coveredRegion;
    const coverageOrder =
      aRegion && bRegion
        ? b.centerError - a.centerError ||
          Number(b.parentAtCenter) - Number(a.parentAtCenter) ||
          Number(bRegion.centered) - Number(aRegion.centered) ||
          bRegion.error - aRegion.error ||
          aRegion.offset - bRegion.offset
        : Number(!!aRegion) - Number(!!bRegion);
    return coverageOrder || a.depth - b.depth || a.offset - b.offset;
  });
  const rootPlacement = placements.get(hierarchy.root)!;
  const rootSse = result.visible
    ? screenSpaceError(
        hierarchy.root,
        rootPlacement.transform,
        rootPlacement.bounds,
        view,
        errorScale,
      )
    : 0;
  return Object.freeze({
    desiredTileIds: Object.freeze(result.desired),
    requestedTileIds: Object.freeze(
      drawn === result.drawn
        ? requested
        : [...new Set([...requested, ...drawn])],
    ),
    drawnTileIds: Object.freeze(drawn),
    recoveringCoverage: result.recoveringCoverage ?? false,
    effectiveScreenSpaceErrorPx: effective,
    rootScreenSpaceErrorPx: rootSse,
    neededSubtreeRequests: Object.freeze([...neededSubtrees.values()]),
    tileById: hierarchy.tileById,
  });
};

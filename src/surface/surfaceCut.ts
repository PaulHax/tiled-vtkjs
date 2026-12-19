import { isBelowHorizon } from "../core/horizon";
import { IDENTITY } from "../core/mat4";
import { boxIntersectsPlanes, distanceToBox } from "../core/orientedBox";
import type { ImagerySource } from "./imagery";
import type { RasterSource } from "./rasterImagery";
import type { SceneCamera } from "../core/sceneCamera";
import {
  geodeticToScene,
  sceneToEcef,
  sceneToGeodetic,
  type SceneFrame,
} from "../core/sceneFrame";
import {
  createSelectionEngine,
  type ContentState,
  type SelectionEngine,
  type StreamNode,
} from "../core/stream/selectionEngine";
import { createTileVolume, type TileVolume } from "../core/stream/tileVolume";
import { dot, subtract } from "../core/vec3";
import type { SurfacePatch } from "./surfacePatch";
import {
  tileChildren,
  tileKey,
  tileRectangle,
  type TileId,
} from "../core/webMercator";

export type SurfaceNode = Pick<
  SurfacePatch,
  "tile" | "bounds" | "surfaceBounds" | "occludee" | "errors" | "geometricError"
>;

/** Exaggerated meters. */
export type HeightEnvelope = Readonly<{
  minimum: number;
  maximum: number;
  /** Extra extent on either side for culling. */
  margin: number;
}>;

type SurfaceStreamNode = StreamNode & {
  readonly description: SurfaceNode;
  /** Pass that last checked the height range. */
  heightFrame: number;
  envelope?: HeightEnvelope;
  bounds: SurfaceNode;
  /** Grid shared with an ancestor or owned by this tile. */
  readonly geometry: SurfaceNode;
};

const sameEnvelope = (
  first: HeightEnvelope | undefined,
  second: HeightEnvelope,
) =>
  !!first &&
  first.minimum === second.minimum &&
  first.maximum === second.maximum &&
  first.margin === second.margin;

const overlapsLongitude = (
  west: number,
  east: number,
  otherWest: number,
  otherEast: number,
) =>
  otherEast >= otherWest
    ? west < otherEast && east > otherWest
    : west < otherEast || east > otherWest;

export const rasterCovers = (
  source: Pick<RasterSource, "coverage">,
  tile: TileId,
) => {
  if (!source.coverage) return true;
  const { west, east, north, south } = tileRectangle(tile);
  const b = source.coverage;
  return (
    north > b.south &&
    south < b.north &&
    overlapsLongitude(west, east, b.west, b.east)
  );
};

/** Target texels per CSS pixel. */
export const targetTexelsPerCssPixel = (
  inputSource: Pick<RasterSource, "texelUnits" | "targetTexelSize">,
  devicePixelRatio: number,
): number =>
  (inputSource.texelUnits === "device" ? Math.min(2, devicePixelRatio) : 1) /
  (inputSource.targetTexelSize ?? 1);

/**
 * Use the geometric mean of the current split width and half the parent's. The
 * tightest eligible layer wins, including own at maximum zoom. Terrain error
 * and curvature do not affect sizing.
 */
export const nominalTileCssPixels = (
  sourceList: readonly Pick<
    RasterSource,
    "tileSize" | "texelUnits" | "targetTexelSize" | "maxZoom" | "coverage"
  >[],
  mapTile: TileId,
  devicePixelRatio: number,
  own: Pick<RasterSource, "tileSize" | "texelUnits" | "targetTexelSize">,
): number => {
  let splitWidth =
    own.tileSize / targetTexelsPerCssPixel(own, devicePixelRatio);
  let parentSplitWidth = splitWidth;
  for (const inputSource of sourceList) {
    if (!rasterCovers(inputSource, mapTile)) continue;
    const size =
      inputSource.tileSize /
      targetTexelsPerCssPixel(inputSource, devicePixelRatio);
    if (mapTile.z < inputSource.maxZoom)
      splitWidth = Math.min(splitWidth, size);
    if (mapTile.z <= inputSource.maxZoom)
      parentSplitWidth = Math.min(parentSplitWidth, size);
  }
  return Math.sqrt((parentSplitWidth / 2) * splitWidth);
};

/** Web Mercator meters at the equator. */
const EQUATOR_LENGTH = 40075016.686;

/**
 * Estimate the tile's CSS width at its nearest ground point. No estimate
 * behind the eye.
 */
export const shownTileCssPixels = (
  frameState: SceneFrame,
  viewCamera: SceneCamera,
  mapTile: TileId,
  heightAt: (lon: number, lat: number) => number | undefined,
): number | undefined => {
  const { west, east, north, south } = tileRectangle(mapTile);
  const eye = sceneToGeodetic(frameState, viewCamera.eye);
  const center = (west + east) / 2;
  const fullTurn = 2 * Math.PI;
  const cursor =
    ((((eye.longitude - center) % fullTurn) + 1.5 * fullTurn) % fullTurn) -
    fullTurn / 2;
  const lon = center + Math.max(west - center, Math.min(east - center, cursor));
  const lat = Math.max(south, Math.min(north, eye.latitude));
  const position = geodeticToScene(frameState, {
    longitude: lon,
    latitude: lat,
    height: heightAt(lon, lat) ?? 0,
  });
  const depth = dot(subtract(position, viewCamera.eye), viewCamera.forward);
  if (viewCamera.far === undefined && depth <= 0) return undefined;
  const metersPerPixel =
    viewCamera.far === undefined
      ? depth / viewCamera.projection.fy
      : 1 / viewCamera.projection.fy;
  return (Math.cos(lat) * EQUATOR_LENGTH) / 2 ** mapTile.z / metersPerPixel;
};

const root: TileId = { z: 0, x: 0, y: 0 };
const INITIAL_DESCRIPTION_MS = 4;
const MAX_DESCRIPTION_MS = 64;

export const createSurfaceCut = (options: {
  readonly frame: SceneFrame;
  readonly maximumPatches: number;
  readonly maximumZoom: number;
  readonly maximumDataZoom: number;
  /** Select the tile grid, the parent grid or the grid backing the parent. */
  readonly geometryLevel: (localZ: number) => number;
  readonly maximumErrorCssPx: number;
  readonly imageryScale?: (bounds: SurfaceNode["surfaceBounds"]) => number;
  readonly describe: (tile: TileId, envelope?: HeightEnvelope) => SurfaceNode;
  /** Omit for fixed bounds. */
  readonly heights?: (mapTile: TileId) => HeightEnvelope;
  readonly imagery: () => readonly ImagerySource[];
  readonly contentState: (node: SurfaceNode) => ContentState;
}) => {
  const children = new WeakMap<StreamNode, readonly StreamNode[]>();
  let camera: SceneCamera;
  let heightFrame = 0;
  let descriptionDeadline = 0;
  let descriptionTimeMs = INITIAL_DESCRIPTION_MS;
  let startedDescriptions = false;
  let deferred = false;
  let eye: ReturnType<typeof sceneToEcef>;
  const boundingVolumes = new WeakMap<SurfaceNode, TileVolume>();
  const volumeOf = (details: SurfaceNode) => {
    let volume = boundingVolumes.get(details);
    if (!volume) {
      const { axes, center: midpoint, halfExtents } = details.bounds;
      const halfAxes = axes.flatMap((axis, index) =>
        axis.map((component) => component * halfExtents[index]!),
      );
      volume = createTileVolume({ center: midpoint, halfAxes }, IDENTITY);
      boundingVolumes.set(details, volume);
    }
    return volume;
  };
  const getGeometry = (
    details: SurfaceNode,
    parentNode: SurfaceStreamNode | undefined,
  ) => {
    const level = options.geometryLevel(details.tile.z);
    if (level === details.tile.z) return details;
    if (level === parentNode?.description.tile.z) return parentNode.description;
    if (level === parentNode?.geometry.tile.z) return parentNode.geometry;
    throw new RangeError(
      "Tile geometry must come from this tile or its parent grid",
    );
  };
  const nodeFor = (
    tile: TileId,
    parent?: SurfaceStreamNode,
  ): SurfaceStreamNode => {
    const coverageBounds = options.heights?.(tile);
    const details = options.describe(tile, coverageBounds);
    const node: SurfaceStreamNode = {
      description: details,
      geometry: getGeometry(details, parent),
      heightFrame,
      envelope: coverageBounds,
      bounds: details,
      key: tileKey(tile),
      // Both tests must see identical bounds.
      get volume() {
        return volumeOf(boundsFor(node));
      },
      geometricError: details.geometricError,
      refine: "replace",
      hasContent: true,
      count: 0,
      bytes: 0,
      children: tile.z < options.maximumZoom ? null : [],
    };
    return node;
  };
  // Exclude traversal before the first description from this budget.
  const canDescribe = () => {
    const timestamp = performance.now();
    if (!startedDescriptions)
      descriptionDeadline = timestamp + descriptionTimeMs;
    else if (timestamp >= descriptionDeadline) {
      deferred = true;
      return false;
    }
    startedDescriptions = true;
    return true;
  };
  // Height updates that miss the deadline use cached bounds until the next
  // pass.
  const boundsFor = (node: SurfaceStreamNode) => {
    if (!options.heights || node.heightFrame === heightFrame)
      return node.bounds;
    node.heightFrame = heightFrame;
    const { tile: mapTile } = node.description;
    const envelope = options.heights(mapTile);
    if (!sameEnvelope(node.envelope, envelope) && canDescribe()) {
      node.envelope = envelope;
      node.bounds = options.describe(mapTile, envelope);
    }
    return node.bounds;
  };
  const tree = {
    root: nodeFor(root),
    // A parent grid can cover a child without fetching its siblings.
    prefetchSibling: () => false,
    budgetGroup: {
      get maxNodes() {
        return options
          .imagery()
          .some((source) => source.texelUnits === "device")
          ? Math.min(128, options.maximumPatches)
          : options.maximumPatches;
      },
    },
    expand(node: StreamNode) {
      let next = children.get(node);
      if (!next) {
        if (!canDescribe()) return null;
        const parent = node as SurfaceStreamNode;
        next = tileChildren(parent.description.tile).map((tile) =>
          nodeFor(tile, parent),
        );
        children.set(node, next);
      }
      return next;
    },
    visible(
      node: StreamNode,
      {
        planes,
      }: { readonly planes: Parameters<typeof boxIntersectsPlanes>[1] },
    ) {
      const { occludee, bounds: extent } = boundsFor(node as SurfaceStreamNode);
      return (
        (!occludee || !isBelowHorizon(eye, occludee)) &&
        boxIntersectsPlanes(extent, planes)
      );
    },
  };
  const selector: SelectionEngine = createSelectionEngine({
    trees: [tree],
    errorTargetPx: 1,
    progressive: true,
    contentState: (node) =>
      options.contentState(boundsFor(node as SurfaceStreamNode)),
    errorMetric(node, _distance, view) {
      const { tile: mapTile, surfaceBounds } = boundsFor(
        node as SurfaceStreamNode,
      );
      if (mapTile.z >= options.maximumZoom) return 0;
      const distance = distanceToBox(surfaceBounds, camera.eye);
      const { tile: geometryTile, errors: failures } = (
        node as SurfaceStreamNode
      ).geometry;
      const geometric = Math.max(
        geometryTile.z < options.maximumDataZoom ? failures.data : 0,
        failures.chordSag,
        failures.precision,
      );
      let error =
        view.screenSpaceError(geometric, distance) / options.maximumErrorCssPx;
      const width =
        2 *
        Math.max(surfaceBounds.halfExtents[0], surfaceBounds.halfExtents[1]);
      let scale: number | undefined;
      for (const source of options.imagery()) {
        if (mapTile.z >= source.maxZoom || !rasterCovers(source, mapTile))
          continue;
        const projected =
          view.screenSpaceError(width / source.tileSize, distance) *
          targetTexelsPerCssPixel(source, camera.devicePixelRatio);
        if (projected <= error) continue;
        // Keep the full terrain cut for layers that end at or before the last elevation level.
        if (
          source.kind === "generated" ||
          source.maxZoom <= options.maximumDataZoom
        )
          error = projected;
        else {
          scale ??= options.imageryScale?.(surfaceBounds) ?? 1;
          error = Math.max(error, projected * scale);
        }
      }
      return error;
    },
  });
  return {
    engine: selector,
    childrenOf: (node: StreamNode) => children.get(node),
    bounds: (node: StreamNode) => boundsFor(node as SurfaceStreamNode),
    descriptionPending: () => deferred,
    update(view: SceneCamera, frame: number) {
      if (!camera || camera !== view) {
        camera = view;
        eye = sceneToEcef(options.frame, view.eye);
      }
      heightFrame += 1;
      if (deferred) selector.invalidate();
      // Give deferred work progressively more time to avoid starving requests.
      descriptionTimeMs = deferred
        ? Math.min(descriptionTimeMs * 2, MAX_DESCRIPTION_MS)
        : INITIAL_DESCRIPTION_MS;
      deferred = false;
      startedDescriptions = false;
      return selector.update(view, frame);
    },
  };
};

export const surfaceDescription = (node: StreamNode) =>
  (node as SurfaceStreamNode).description;

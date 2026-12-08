import { isBelowHorizon } from "../core/horizon";
import { IDENTITY } from "../core/mat4";
import { boxIntersectsPlanes, distanceToBox } from "../core/orientedBox";
import type { RasterSource } from "./rasterImagery";
import type { SceneCamera } from "../core/sceneCamera";
import { sceneToEcef, type SceneFrame } from "../core/sceneFrame";
import {
  createSelectionEngine,
  type ContentState,
  type StreamNode,
} from "../core/stream/selectionEngine";
import { createTileVolume } from "../core/stream/tileVolume";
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

export type HeightEnvelope = readonly [minimum: number, maximum: number];

type SurfaceStreamNode = StreamNode & {
  readonly parent?: SurfaceStreamNode;
  heightFrame: number;
  envelope?: HeightEnvelope;
  boundedBy?: HeightEnvelope;
  tight?: SurfaceNode;
  readonly description: SurfaceNode;
};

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

const root: TileId = { z: 0, x: 0, y: 0 };

export const createSurfaceCut = (options: {
  readonly frame: SceneFrame;
  readonly maximumPatches: number;
  readonly maximumZoom: number;
  readonly maximumDataZoom: number;
  readonly maximumErrorCssPx: number;
  readonly describe: (tile: TileId, envelope?: HeightEnvelope) => SurfaceNode;
  readonly heights?: (key: string) => HeightEnvelope | undefined;
  readonly imagery: () => readonly RasterSource[];
  readonly contentState: (node: SurfaceNode) => ContentState;
}) => {
  const children = new WeakMap<StreamNode, readonly StreamNode[]>();
  let camera: SceneCamera;
  let heightFrame = 0;
  let descriptionDeadline = 0;
  let describedThisPass = false;
  let deferred = false;
  let eye: ReturnType<typeof sceneToEcef>;
  const nodeFor = (
    tile: TileId,
    parent?: SurfaceStreamNode,
  ): SurfaceStreamNode => {
    const description = options.describe(tile);
    const { axes, center, halfExtents } = description.bounds;
    const halfAxes = axes.flatMap((axis, i) =>
      axis.map((component) => component * halfExtents[i]!),
    );
    return {
      description,
      parent,
      heightFrame: -1,
      key: tileKey(tile),
      volume: createTileVolume({ center, halfAxes }, IDENTITY),
      geometricError: description.geometricError,
      refine: "replace",
      hasContent: true,
      count: 0,
      bytes: 0,
      children: tile.z < options.maximumZoom ? null : [],
    };
  };
  const inherit = (node: SurfaceStreamNode): HeightEnvelope | undefined => {
    if (node.heightFrame !== heightFrame) {
      node.heightFrame = heightFrame;
      node.envelope =
        options.heights?.(node.key) ??
        (node.parent ? inherit(node.parent) : undefined);
    }
    return node.envelope;
  };
  const canDescribe = () => {
    if (describedThisPass && performance.now() >= descriptionDeadline) {
      deferred = true;
      return false;
    }
    describedThisPass = true;
    return true;
  };
  const boundsFor = (node: SurfaceStreamNode) => {
    if (!options.heights) return node.description;
    const envelope = node.parent ? inherit(node.parent) : undefined;
    if (!envelope) return node.description;
    if (node.boundedBy !== envelope) {
      // Keep conservative bounds until this pass can tighten them.
      if (!canDescribe()) return node.description;
      node.boundedBy = envelope;
      node.tight = options.describe(node.description.tile, envelope);
    }
    return node.tight!;
  };
  const tree = {
    root: nodeFor(root),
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
      const surface = node as SurfaceStreamNode;
      const { occludee, bounds } = boundsFor(surface);
      return (
        (!occludee || !isBelowHorizon(eye, occludee)) &&
        (bounds === surface.description.bounds ||
          boxIntersectsPlanes(bounds, planes))
      );
    },
  };
  const engine = createSelectionEngine({
    trees: [tree],
    errorTargetPx: 1,
    progressive: true,
    contentState: (node) =>
      options.contentState((node as SurfaceStreamNode).description),
    errorMetric(node, _distance, view) {
      const { tile, errors, surfaceBounds } = boundsFor(
        node as SurfaceStreamNode,
      );
      if (tile.z >= options.maximumZoom) return 0;
      const distance = distanceToBox(surfaceBounds, camera.eye);
      const geometric = Math.max(
        tile.z < options.maximumDataZoom ? errors.data : 0,
        errors.chordSag,
        errors.precision,
      );
      let error =
        view.screenSpaceError(geometric, distance) / options.maximumErrorCssPx;
      const width =
        2 *
        Math.max(surfaceBounds.halfExtents[0], surfaceBounds.halfExtents[1]);
      for (const source of options.imagery()) {
        if (tile.z >= source.maxZoom || !rasterCovers(source, tile)) continue;
        const deviceScale =
          source.texelUnits === "device"
            ? Math.min(2, camera.devicePixelRatio)
            : 1;
        error = Math.max(
          error,
          (view.screenSpaceError(width / source.tileSize, distance) *
            deviceScale) /
            (source.targetTexelSize ?? 1),
        );
      }
      return error;
    },
  });
  return {
    engine,
    childrenOf: (node: StreamNode) => children.get(node),
    descriptionPending: () => deferred,
    update(view: SceneCamera, frame: number) {
      if (!camera || camera !== view) {
        camera = view;
        eye = sceneToEcef(options.frame, view.eye);
      }
      heightFrame += 1;
      if (deferred) engine.invalidate();
      deferred = false;
      describedThisPass = false;
      descriptionDeadline = performance.now() + 4;
      return engine.update(view, frame);
    },
  };
};

export const surfaceDescription = (node: StreamNode) =>
  (node as SurfaceStreamNode).description;

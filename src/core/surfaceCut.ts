import { isBelowHorizon } from "./horizon";
import { IDENTITY } from "./mat4";
import { distanceToBox } from "./orientedBox";
import type { RasterSource } from "./rasterImagery";
import type { SceneCamera } from "./sceneCamera";
import { sceneToEcef, type SceneFrame } from "./sceneFrame";
import {
  createSelectionEngine,
  type ContentState,
  type StreamNode,
} from "./stream/selectionEngine";
import { createTileVolume } from "./stream/tileVolume";
import type { SurfacePatch } from "./surfacePatch";
import {
  tileChildren,
  tileKey,
  tileRectangle,
  type TileId,
} from "./webMercator";

export type SurfaceNode = Pick<
  SurfacePatch,
  "tile" | "bounds" | "surfaceBounds" | "occludee" | "errors" | "geometricError"
>;

type SurfaceStreamNode = StreamNode & {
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

export const rasterCovers = (source: RasterSource, tile: TileId) => {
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
  readonly describe: (tile: TileId) => SurfaceNode;
  readonly imagery: () => readonly RasterSource[];
  readonly contentState: (node: SurfaceNode) => ContentState;
}) => {
  const children = new WeakMap<StreamNode, readonly StreamNode[]>();
  let camera: SceneCamera;
  let eye: ReturnType<typeof sceneToEcef>;
  const nodeFor = (tile: TileId): SurfaceStreamNode => {
    const description = options.describe(tile);
    const { axes, center, halfExtents } = description.bounds;
    const halfAxes = axes.flatMap((axis, i) =>
      axis.map((component) => component * halfExtents[i]!),
    );
    return {
      description,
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
        next = tileChildren((node as SurfaceStreamNode).description.tile).map(
          nodeFor,
        );
        children.set(node, next);
      }
      return next;
    },
    visible(node: StreamNode) {
      const { occludee } = (node as SurfaceStreamNode).description;
      return !occludee || !isBelowHorizon(eye, occludee);
    },
  };
  const engine = createSelectionEngine({
    trees: [tree],
    errorTargetPx: 1,
    loadSiblings: false,
    progressive: true,
    contentState: (node) =>
      options.contentState((node as SurfaceStreamNode).description),
    errorMetric(node, _distance, view) {
      const { tile, errors, surfaceBounds } = (node as SurfaceStreamNode)
        .description;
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
    update(view: SceneCamera, frame: number) {
      if (!camera || camera !== view) {
        camera = view;
        eye = sceneToEcef(options.frame, view.eye);
      }
      return engine.update(view, frame);
    },
  };
};

export const surfaceDescription = (node: StreamNode) =>
  (node as SurfaceStreamNode).description;

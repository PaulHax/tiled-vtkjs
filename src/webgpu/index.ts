export {
  createSceneHost,
  type FrameReport,
  type GpuTelemetry,
  type SceneHost,
  type SceneHostOptions,
} from "./sceneHost";
export {
  createSurfaceLayer,
  type SurfaceEntry,
  type SurfaceLayer,
  type SurfaceLayerOptions,
  type SurfacePresentation,
} from "./surfaceLayer";

export {
  WGS84_A,
  WGS84_B,
  geodeticFromDegrees,
  type Geodetic,
} from "../core/ellipsoid";
export { decodeGeoidGrid, type GeoidGrid } from "../core/geoidGrid";
export type { Vec3 } from "../core/geometry";
export type {
  FrameContext,
  RenderLayer,
  RenderPassKind,
} from "../core/renderLayer";
export type { RasterSource } from "../core/rasterImagery";
export {
  cameraRight,
  lookAt,
  projectToCssPx,
  rayThroughCssPixel,
  type CameraCalibration,
  type SceneCamera,
} from "../core/sceneCamera";
export {
  createSceneFrame,
  geodeticToScene,
  sceneToGeodetic,
  sceneUp,
  type SceneFrame,
} from "../core/sceneFrame";
export {
  createSceneNavigation,
  createLocalSceneNavigation,
  type SceneExtent,
  type SceneNavigation,
  type SceneNavigationOptions,
} from "../core/sceneNavigation";
export {
  createSurfaceMember,
  type SurfaceDrawSet,
  type SurfaceGeometrySource,
  type SurfaceMember,
  type SurfaceMemberOptions,
} from "../core/surfaceMember";
export {
  tessellatePatch,
  type HeightExaggeration,
  type HeightSampler,
  type PatchOptions,
  type SurfacePatch,
} from "../core/surfacePatch";
export type { SurfaceHit } from "../core/surfacePicking";
export {
  createTerrainSurfaceSource,
  type TerrainSource,
} from "../core/terrainHeight";
export {
  mercatorYToLatitude,
  tileChildren,
  tileContaining,
  tileRectangle,
  type TileId,
} from "../core/webMercator";

export type { SurfaceFootprint } from "../core/surfaceClipping";

export {
  createFrameLoop,
  type FrameLoop,
  type FrameLoopOptions,
  type RenderTick,
} from "./frameLoop";

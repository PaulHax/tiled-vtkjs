export { decodeGeoidGrid, type GeoidGrid } from "../core/geoidGrid";
export type { Attribution } from "../core/attribution";
export {
  mercatorYToLatitude,
  tileChildren,
  tileContaining,
  tileRectangle,
  type GeodeticRectangle,
  type TileId,
} from "../core/webMercator";
export type {
  DecodedImageryTile,
  GeneratedImagerySource,
  ImageryPainter,
  ImagerySource,
  ImageryTile,
  PaintedImageryTile,
} from "./imagery";
export type { RasterSource } from "./rasterImagery";
export type { SurfaceFootprint } from "./surfaceClipping";
export {
  createSurfaceMember,
  patchDraw,
  type SurfaceDraw,
  type SurfaceDrawSet,
  type SurfaceGeometrySource,
  type SurfaceMember,
  type SurfaceMemberOptions,
} from "./surfaceMember";
export {
  tessellatePatch,
  type HeightExaggeration,
  type HeightSampler,
  type PatchOptions,
  type SurfacePatch,
} from "./surfacePatch";
export type { SurfaceHit } from "./surfacePicking";
export {
  createTerrainSurfaceSource,
  sampleTerrainHeight,
  type TerrainSource,
} from "./terrainHeight";

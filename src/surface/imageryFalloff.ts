import type { Vec3 } from "../core/geometry";
import type { OrientedBox } from "../core/orientedBox";
import { projectedErrorCssPx, type SceneCamera } from "../core/sceneCamera";
import { dot, subtract } from "../core/vec3";
import { keyAtZoom, type TileId } from "../core/webMercator";
import type { RasterSource } from "./rasterImagery";
import { targetTexelsPerCssPixel } from "./surfaceCut";

/** Limit the grazing angle to 85 degrees. */
const MIN_COSINE = Math.cos((85 * Math.PI) / 180);

/**
 * Each halving of the nadir cosine costs falloff levelsToDrop. Consume excess
 * density before reducing zoom within the source range.
 */
export const imageryTileWithFalloff = (
  viewCamera: SceneCamera,
  down: Vec3,
  distanceFalloff: number,
  inputSource: Pick<
    RasterSource,
    "tileSize" | "texelUnits" | "targetTexelSize" | "minZoom" | "maxZoom"
  >,
  mapTile: TileId,
  bounds: OrientedBox,
): TileId => {
  if (distanceFalloff <= 0) return mapTile;
  const { center: midpoint, axes, halfExtents } = bounds;
  const toEye = subtract(viewCamera.eye, midpoint);
  const pickRay: [number, number, number] = [-toEye[0], -toEye[1], -toEye[2]];
  let inside = true;
  for (let first = 0; first < 3; first += 1) {
    const dimension = axes[first]!;
    const tileExtent = halfExtents[first]!;
    const along = dot(toEye, dimension);
    inside &&= Math.abs(along) <= tileExtent;
    const cursor = Math.max(-tileExtent, Math.min(tileExtent, along));
    pickRay[0] += dimension[0] * cursor;
    pickRay[1] += dimension[1] * cursor;
    pickRay[2] += dimension[2] * cursor;
  }
  // A ray from inside has no reliable direction.
  if (inside) return mapTile;
  const distance = Math.hypot(pickRay[0], pickRay[1], pickRay[2]);
  const cosine = distance > 0 ? dot(pickRay, down) / distance : 1;
  const zoomDrop = -distanceFalloff * Math.log2(Math.max(MIN_COSINE, cosine));
  const texelsPerPixel = targetTexelsPerCssPixel(
    inputSource,
    viewCamera.devicePixelRatio,
  );
  const finestZoom = Math.min(mapTile.z, inputSource.maxZoom);
  const pixelWidth =
    2 *
    Math.max(halfExtents[0], halfExtents[1]) *
    2 ** (mapTile.z - finestZoom);
  const texelWidthCss =
    projectedErrorCssPx(
      viewCamera,
      pixelWidth / inputSource.tileSize,
      distance,
    ) * texelsPerPixel;
  const surplusZoom = -Math.log2(Math.min(1, texelWidthCss));
  const levelsToDrop = Math.min(
    finestZoom - (inputSource.minZoom ?? 0),
    Math.floor(zoomDrop - surplusZoom),
  );
  return levelsToDrop > 0
    ? keyAtZoom(mapTile, finestZoom - levelsToDrop)
    : mapTile;
};

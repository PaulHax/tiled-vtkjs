import type { Vec3 } from "../../core/geometry";
import { isBelowHorizon, pointOccludee } from "../../core/horizon";
import { projectToCssPx, type SceneCamera } from "../../core/sceneCamera";
import {
  geodeticToScene,
  sceneToEcef,
  type SceneFrame,
} from "../../core/sceneFrame";
import { dot, subtract } from "../../core/vec3";
import {
  mercatorYToLatitude,
  tileKey,
  type TileId,
} from "../../core/webMercator";
import { VECTOR_TILE_EXTENT } from "../mvt/vectorTile";
import {
  VIEWPORT_PADDING,
  type AreaLocation,
  type SymbolProjection,
} from "./placement";

/** Equatorial length in metres used by MapLibre. */
const EQUATOR_LENGTH = 40075016.686;

export type LabelProjectionOptions = Readonly<{
  frame: SceneFrame;
  camera: SceneCamera;
  /**
   * Sample rendered height above the ellipsoid at longitude and latitude in radians.
   * Outside the mesh the result is undefined.
   */
  heightAt: (lon: number, lat: number) => number | undefined;
  /** Rendered height bounds for a geographic rectangle in radians. */
  heightRange: (
    west: number,
    south: number,
    eastward: number,
    northward: number,
  ) => { readonly minimum: number; readonly maximum: number } | undefined;
}>;

export type LabelProjection = Readonly<{
  project: SymbolProjection;
  locateArea: AreaLocation;
  scenePoint: (
    mapTile: TileId,
    tileX: number,
    tileY: number,
  ) => Vec3 | undefined;
}>;

/** Without coverage, ground is null and the position lies on the ellipsoid. */
type TerrainPoint = Readonly<{
  latitude: number;
  ground: number | null;
  point: Vec3;
}>;

const geodeticOf = (mapTile: TileId, tileX: number, tileY: number) => {
  const n = 2 ** mapTile.z;
  return {
    longitude:
      ((mapTile.x + tileX / VECTOR_TILE_EXTENT) / n) * 2 * Math.PI - Math.PI,
    latitude: mercatorYToLatitude((mapTile.y + tileY / VECTOR_TILE_EXTENT) / n),
  };
};

/**
 * Share read-only positions and sampled heights between layout and drawing for one
 * view. Project visible points inside the padded viewport above the horizon.
 */
export const createLabelProjection = ({
  frame: frameState,
  camera: viewCamera,
  heightAt,
  heightRange,
}: LabelProjectionOptions): LabelProjection => {
  const points = new Map<string, TerrainPoint>();
  const eyeEcef = sceneToEcef(frameState, viewCamera.eye);
  const [width, height] = viewCamera.viewportCssPx;
  const focalLength = viewCamera.projection.fy;

  const groundPoint = (
    mapTile: TileId,
    tileX: number,
    tileY: number,
  ): TerrainPoint => {
    const key = tileKey(mapTile) + "/" + tileX + "/" + tileY;
    let cachedProjection = points.get(key);
    if (!cachedProjection) {
      const location = geodeticOf(mapTile, tileX, tileY);
      const ground = heightAt(location.longitude, location.latitude) ?? null;
      cachedProjection = {
        latitude: location.latitude,
        ground,
        point: geodeticToScene(frameState, {
          ...location,
          height: ground ?? 0,
        }),
      };
      points.set(key, cachedProjection);
    }
    return cachedProjection;
  };

  const scenePoint = (mapTile: TileId, tileX: number, tileY: number) => {
    const { ground, point } = groundPoint(mapTile, tileX, tileY);
    return ground === null ? undefined : point;
  };

  const zoomAt = (point: Vec3, lat: number) => {
    const pixelSizeMetres =
      viewCamera.far === undefined
        ? dot(subtract(point, viewCamera.eye), viewCamera.forward) / focalLength
        : 1 / focalLength;
    return Math.log2(
      (Math.cos(lat) * EQUATOR_LENGTH) / (512 * pixelSizeMetres),
    );
  };

  const screenOf = (point: Vec3, lat: number) => {
    const screenPoint = projectToCssPx(viewCamera, point);
    return screenPoint
      ? { x: screenPoint[0], y: screenPoint[1], zoom: zoomAt(point, lat) }
      : undefined;
  };

  const locateArea: AreaLocation = (mapTile, x1, y1, x2, y2) => {
    if (x1 === x2 && y1 === y2) {
      const { latitude: lat, point } = groundPoint(mapTile, x1, y1);
      return [screenOf(point, lat)];
    }
    const northWest = geodeticOf(mapTile, x1, y1);
    const southEast = geodeticOf(mapTile, x2, y2);
    const interval = heightRange(
      northWest.longitude,
      southEast.latitude,
      southEast.longitude,
      northWest.latitude,
    );
    const cornerPoints = [
      [x1, y1],
      [x2, y1],
      [x1, y2],
      [x2, y2],
    ] as const;
    if (!interval)
      return cornerPoints.map(([localX, localY]) => {
        const { latitude: lat, point } = groundPoint(mapTile, localX, localY);
        return screenOf(point, lat);
      });
    return cornerPoints.flatMap(([localX, localY]) => {
      const location = geodeticOf(mapTile, localX, localY);
      return [interval.minimum, interval.maximum].map((height) =>
        screenOf(
          geodeticToScene(frameState, { ...location, height }),
          location.latitude,
        ),
      );
    });
  };

  const project: SymbolProjection = (mapTile, tileX, tileY) => {
    const { latitude: lat, ground, point } = groundPoint(mapTile, tileX, tileY);
    if (ground === null) return undefined;
    const screenPoint = projectToCssPx(viewCamera, point);
    if (
      !screenPoint ||
      screenPoint[0] < -VIEWPORT_PADDING ||
      screenPoint[0] > width + VIEWPORT_PADDING ||
      screenPoint[1] < -VIEWPORT_PADDING ||
      screenPoint[1] > height + VIEWPORT_PADDING
    )
      return undefined;
    if (
      isBelowHorizon(
        eyeEcef,
        pointOccludee(sceneToEcef(frameState, point), ground),
      )
    )
      return undefined;
    return {
      x: screenPoint[0],
      y: screenPoint[1],
      zoom: zoomAt(point, lat),
    };
  };

  return { project, locateArea, scenePoint };
};

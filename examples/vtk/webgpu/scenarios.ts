import {
  geodeticFromDegrees,
  geodeticNormal,
  type Geodetic,
} from "../../../src/core/ellipsoid";
import type { Vec3 } from "../../../src/core/geometry";
import { lookAt, type SceneCamera } from "../../../src/core/sceneCamera";
import {
  createSceneFrame,
  ecefDirectionToScene,
  geodeticToScene,
  type SceneFrame,
} from "../../../src/core/sceneFrame";
import {
  tessellatePatch,
  type HeightSampler,
  type SurfacePatch,
} from "../../../src/surface/surfacePatch";
import {
  mercatorYToLatitude,
  tileContaining,
  tileKey,
  tileRectangle,
  type TileId,
} from "../../../src/core/webMercator";

/** Shared by the example page and its browser checks, so both build the same scene. */
export const VIEWPORT: readonly [number, number] = [640, 480];
export const ORIGIN = geodeticFromDegrees(-122.4194, 37.7749, 0);
export const SEGMENTS = 32;

export const sceneFrame = (): SceneFrame => createSceneFrame(ORIGIN);

const north = (g: Geodetic): Vec3 => {
  const s = Math.sin(g.latitude);
  return [
    -s * Math.cos(g.longitude),
    -s * Math.sin(g.longitude),
    Math.cos(g.latitude),
  ];
};

/** Looks straight down at `ground` from `height` meters above it, north up. */
export const nadirCamera = (
  frame: SceneFrame,
  ground: Geodetic,
  height: number,
): SceneCamera => {
  const eye = geodeticToScene(frame, {
    ...ground,
    height: ground.height + height,
  });
  const down = ecefDirectionToScene(
    frame,
    geodeticNormal(ground.longitude, ground.latitude),
  );
  const target: Vec3 = [eye[0] - down[0], eye[1] - down[1], eye[2] - down[2]];
  const up =
    Math.abs(Math.cos(ground.latitude)) > 1e-9
      ? ecefDirectionToScene(frame, north(ground))
      : ecefDirectionToScene(frame, [-Math.sign(ground.latitude) || -1, 0, 0]);
  return lookAt(eye, target, up, { viewportCssPx: VIEWPORT });
};

/** The precision probe: a tile split at its middle meridian, far from the origin. */
export const precisionTarget = geodeticFromDegrees(-100.3, 40.2, 0);

export const precisionScene = (zoom: number, eastOffsetMeters: number) => {
  const frame = sceneFrame();
  const tile = tileContaining(
    precisionTarget.longitude,
    precisionTarget.latitude,
    zoom,
  );
  const rect = tileRectangle(tile);
  const middleLongitude = (rect.west + rect.east) / 2;
  const middleLatitude = mercatorYToLatitude((tile.y + 0.5) / 2 ** tile.z);
  const metersPerRadian = 6378137 * Math.cos(middleLatitude);
  const ground: Geodetic = {
    longitude: middleLongitude + eastOffsetMeters / metersPerRadian,
    latitude: middleLatitude,
    height: 0,
  };
  const patch = tessellatePatch(frame, tile, { segments: SEGMENTS });
  const camera = nadirCamera(frame, ground, 0.01);
  return { frame, tile, patch, camera };
};

/** Scene positions of the patch's middle column at the middle two rows. */
export const precisionEdge = (patch: SurfacePatch): [Vec3, Vec3] => {
  const side = patch.segments + 3;
  const i = patch.segments / 2 + 1;
  const at = (j: number): Vec3 => {
    const k = (j * side + i) * 3;
    return [
      patch.scenePositions[k]!,
      patch.scenePositions[k + 1]!,
      patch.scenePositions[k + 2]!,
    ];
  };
  return [at(patch.segments / 2 + 1), at(patch.segments / 2 + 2)];
};

/** Two copies of one tile, the second a meter higher, seen from 10 km. */
export const depthScene = () => {
  const frame = sceneFrame();
  const target = geodeticFromDegrees(-122.3, 37.9, 0);
  const tile = tileContaining(target.longitude, target.latitude, 13);
  const rect = tileRectangle(tile);
  const center: Geodetic = {
    longitude: (rect.west + rect.east) / 2,
    latitude: mercatorYToLatitude((tile.y + 0.5) / 2 ** tile.z),
    height: 0,
  };
  const flat =
    (h: number): HeightSampler =>
    () =>
      h;
  const ground = tessellatePatch(frame, tile, {
    segments: SEGMENTS,
    height: flat(0),
  });
  const raised = tessellatePatch(frame, tile, {
    segments: SEGMENTS,
    height: flat(1),
  });
  const southOfCenter: Geodetic = {
    ...center,
    latitude: center.latitude - 10_000 / 6378137,
    height: 3000,
  };
  const eye = geodeticToScene(frame, southOfCenter);
  const look = geodeticToScene(frame, center);
  const up = ecefDirectionToScene(
    frame,
    geodeticNormal(center.longitude, center.latitude),
  );
  const camera = lookAt(eye, look, up, { viewportCssPx: VIEWPORT });
  return { frame, ground, raised, camera, tile };
};

export const globeCamera = (
  frame: SceneFrame,
  longitudeDegrees: number,
  latitudeDegrees: number,
  altitude: number,
) =>
  nadirCamera(
    frame,
    geodeticFromDegrees(longitudeDegrees, latitudeDegrees, 0),
    altitude,
  );

const PALETTE: readonly (readonly [number, number, number, number])[] = [
  [0.27, 0.51, 0.71, 1],
  [0.4, 0.69, 0.38, 1],
  [0.85, 0.65, 0.25, 1],
  [0.72, 0.36, 0.42, 1],
  [0.5, 0.45, 0.75, 1],
];

export const tileColor = (tile: TileId) =>
  PALETTE[(tile.x * 7 + tile.y * 3 + tile.z) % PALETTE.length]!;

export { tileKey };

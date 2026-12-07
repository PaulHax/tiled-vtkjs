import { describeFlatPatch } from "../../../../src/surface/surfacePatch.ts";
import {
  boxIntersectsPlanes,
  distanceToBox,
} from "../../../../src/core/orientedBox.ts";
import {
  createSceneFrame,
  ecefDirectionToScene,
  ecefToScene,
} from "../../../../src/core/sceneFrame.ts";
import { boxOccludee, isBelowHorizon } from "../../../../src/core/horizon.ts";
import {
  cullingPlanes,
  lookAt,
  projectedErrorCssPx,
} from "../../../../src/core/sceneCamera.ts";
import { tileChildren, tileKey } from "../../../../src/core/webMercator.ts";
import { poseToEcef } from "../peers/track.mjs";

const segments = 32;
const elevationMaxZoom = 12;
const imageryMaxZoom = 16;
const imageryTileSize = 256;
const finestError = 3;
const radians = (degrees) => (degrees * Math.PI) / 180;

const shift = (box, height) => ({
  ...box,
  center: box.center.map(
    (component, axis) => component + box.axes[2][axis] * height,
  ),
});

export const alignedCut = (pose, dpr, width, height, texelUnits) => {
  const frame = createSceneFrame({
    longitude: radians(pose.lon),
    latitude: radians(pose.lat),
    height: pose.h,
  });
  const ecef = poseToEcef(pose);
  const camera = lookAt(
    ecefToScene(frame, ecef.eye),
    ecefToScene(frame, ecef.target),
    ecefDirectionToScene(frame, ecef.up),
    {
      viewportCssPx: [width, height],
      verticalFov: 2 * Math.atan(1 / 3),
      devicePixelRatio: dpr,
    },
  );
  const planes = cullingPlanes(camera);
  const cut = [];
  const stack = [{ z: 0, x: 0, y: 0 }];
  for (let tile = stack.pop(); tile; tile = stack.pop()) {
    const data =
      tile.z < elevationMaxZoom
        ? finestError * 2 ** (elevationMaxZoom - tile.z)
        : 0;
    const flat = describeFlatPatch(frame, tile, segments, data);
    const bounds = shift(flat.bounds, pose.h);
    const occludee = boxOccludee(frame, bounds, pose.h - flat.errors.chordSag);
    if (
      !boxIntersectsPlanes(bounds, planes) ||
      (occludee && isBelowHorizon(ecef.eye, occludee))
    ) {
      continue;
    }
    const surface = shift(flat.surfaceBounds, pose.h);
    const distance = distanceToBox(surface, camera.eye);
    const geometryError = projectedErrorCssPx(
      camera,
      Math.max(data, flat.errors.chordSag, flat.errors.precision),
      distance,
    );
    const surfaceWidth =
      2 * Math.max(surface.halfExtents[0], surface.halfExtents[1]);
    const texelError =
      projectedErrorCssPx(camera, surfaceWidth / imageryTileSize, distance) *
      (texelUnits === "device" ? dpr : 1);
    if (
      (tile.z < imageryMaxZoom && texelError > 1) ||
      (tile.z < 22 && geometryError > 1)
    ) {
      stack.push(...tileChildren(tile));
    } else {
      cut.push(tile);
    }
  }
  const gridVertices = (segments + 1) ** 2 + 4 * (segments + 1);
  const triangleVertices = 6 * (segments ** 2 + 4 * segments);
  return {
    renderTiles: cut.length,
    instances: cut.length,
    gridVertices: cut.length * gridVertices,
    triangleVertices: cut.length * triangleVertices,
    tileKeys: cut.map(tileKey).sort(),
  };
};

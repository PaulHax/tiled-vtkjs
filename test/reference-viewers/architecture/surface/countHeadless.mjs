import { writeFile } from "node:fs/promises";
import { createServer } from "vite";
import { makeTrack } from "../peers/track.mjs";

const [output] = process.argv.slice(2);
if (!output) throw new Error("usage: countHeadless.mjs <output-file>");
const mapLibre = "/test/reference-viewers/node_modules/maplibre-gl/src";
const width = 1280;
const height = 720;
const route = makeTrack("terrain");
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
  ssr: { noExternal: true },
});
try {
  const [
    { alignedCut },
    { LngLat },
    { coveringTiles },
    { createCameraContext },
    { createCameraViewState },
    { projectCamera },
    updates,
  ] = await Promise.all([
    vite.ssrLoadModule(
      "/test/reference-viewers/architecture/surface/alignedCut.mjs",
    ),
    vite.ssrLoadModule(mapLibre + "/geo/lng_lat.ts"),
    vite.ssrLoadModule(mapLibre + "/geo/projection/covering_tiles.ts"),
    vite.ssrLoadModule(mapLibre + "/camera/camera_context.ts"),
    vite.ssrLoadModule(mapLibre + "/camera/camera_view_state.ts"),
    vite.ssrLoadModule(mapLibre + "/camera/project_camera.ts"),
    vite.ssrLoadModule(mapLibre + "/camera/camera_updates.ts"),
  ]);
  const context = createCameraContext();
  const rows = [];
  for (const pitch of [0, 60]) {
    for (const { name, pose: routePose } of route.refs) {
      const pose = { ...routePose, tilt: pitch };
      const ground = pose.h - route.geoidN;
      let view = createCameraViewState();
      view = updates.resize(view, context, width, height);
      view = updates.setRenderWorldCopies(
        view,
        context.worldCoordinateHelper,
        false,
      );
      view = updates.setCenter(view, context, new LngLat(pose.lon, pose.lat));
      view = updates.setPitch(view, pitch);
      view = updates.setBearing(view, pose.heading);
      view = updates.setElevation(view, context, ground);
      view = updates.setZoom(
        view,
        context,
        Math.log2(
          (height *
            1.5 *
            2 *
            Math.PI *
            6378137 *
            Math.cos((pose.lat * Math.PI) / 180)) /
            (512 * pose.range),
        ),
      );
      const projected = projectCamera(view, context);
      const terrain = {
        getMinMaxElevation: () => ({
          minElevation: ground,
          maxElevation: ground,
        }),
      };
      const renderTiles = coveringTiles(
        projected,
        context.worldCoordinateHelper,
        {
          tileSize: 512,
          minzoom: 0,
          maxzoom: 22,
          reparseOverscaled: false,
          terrain,
        },
      );
      for (const dpr of [1, 2]) {
        rows.push({
          name,
          pitch,
          dpr,
          mapLibre: { renderTiles: renderTiles.length, meshSegments: 128 },
          alignedCss: alignedCut(pose, dpr, width, height, "css"),
          alignedDevice: alignedCut(pose, dpr, width, height, "device"),
        });
        console.log(
          name,
          pitch,
          dpr,
          renderTiles.length,
          rows.at(-1).alignedCss.renderTiles,
          rows.at(-1).alignedDevice.renderTiles,
        );
      }
    }
  }
  await writeFile(output, JSON.stringify(rows, null, 2));
} finally {
  await vite.close();
}

import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray";
import vtkPointGaussianMapper from "@kitware/vtk.js/Rendering/Core/PointGaussianMapper";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";

import { createMemoryPool, type MemberPickResult } from "tiled-vtkjs/core";
import type { RasterImage } from "../../../src/core/rasterImagery";
import type { TileContentAdapterFactory } from "tiled-vtkjs/tiles3d/vtk";
import {
  WGS84_A,
  cameraRight,
  createSceneFrame,
  createSceneHost,
  createSurfaceLayer,
  createSurfaceMember,
  createTerrainSurfaceSource,
  decodeGeoidGrid,
  geodeticFromDegrees,
  geodeticToScene,
  lookAt,
  mercatorYToLatitude,
  rayThroughCssPixel,
  sceneToGeodetic,
  sceneUp,
  tessellatePatch,
  tileChildren,
  tileContaining,
  tileRectangle,
  type RasterSource,
  type SceneCamera,
  type SurfaceEntry,
  type SurfaceFootprint,
  type SurfaceGeometrySource,
  type SurfacePatch,
  type TileId,
  type Vec3,
} from "tiled-vtkjs/webgpu";

import { createDecodeWorkers, decodeWasmUrls } from "../scene/decodeAssets";
import { renderDiagnostics } from "../scene/diagnostics";
import { installGlobeNavigation } from "./navigation";
import {
  depthScene,
  globeCamera,
  nadirCamera,
  precisionScene,
  SEGMENTS,
  VIEWPORT,
  sceneFrame,
  tileColor,
  tileKey,
} from "./scenarios";

const PCT1_DIAMETER_CSS_PX = 9;
const RED = [0.9, 0.1, 0.1, 1] as const;
const BLUE = [0.1, 0.2, 0.9, 1] as const;

const params = new URLSearchParams(window.location.search);
const fixtureDataError = Number(params.get("dataError") ?? 0);
const scenario = params.get("scenario") ?? "globe";
const container = document.querySelector<HTMLElement>("#viewer")!;
const sharedMemory = scenario === "shared-memory";
const coverageTransition = scenario === "coverage-transition";
const rasterCoverage = coverageTransition && params.get("raster") === "1";
const streamedSurface = scenario === "streamed-surface";
const showGlobeAssets = scenario === "globe-assets";
const showSite = scenario === "site" || showGlobeAssets;
const showPresidio = scenario === "presidio";
const earthImagery = showGlobeAssets || showPresidio;
const showRaster = scenario === "raster" || showSite || showPresidio;
const rasterNavigation =
  earthImagery || (showRaster && params.get("navigation") === "1");
const showMesh = scenario === "mesh" || showSite;
const showPoints = scenario === "points" || showSite;
const showSourceOver = scenario === "source-over";
const showSplats =
  scenario === "splats" ||
  showGlobeAssets ||
  (showSite && params.get("splats") === "1");
const showTerrain =
  scenario === "terrain" ||
  scenario === "site" ||
  showPresidio ||
  (showGlobeAssets && params.get("terrain") === "1");
const showClearance = showTerrain && params.get("dem") === "clearance";
const showBathymetry = showTerrain && params.get("dem") === "bathymetry";
const showMixedTerrain = showTerrain && params.get("dem") === "mixed";
const showTerrainClip = showTerrain && params.get("clip") === "1";
const terrainNavigation =
  showSite || (showTerrain && params.get("navigation") === "1");
const showOverlay = showSite || (showRaster && params.get("overlay") === "1");
const rasterZoom = Number(
  params.get("rasterZoom") ??
    (showGlobeAssets && params.get("imagery") !== "local"
      ? 16
      : earthImagery
        ? 14
        : 1),
);
const rasterTileSize = earthImagery ? 256 : 128;
const rasterCapacity = Number(
  params.get("rasterCapacity") ?? (earthImagery ? 64 : 16),
);
const presidioData = "/presidio-data";
const sampleAssets = new URL("../globe-assets/", window.location.href);
const georeferencedImagery =
  "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}";
const rasterFixture = "../webgpu-fixtures/imagery";
const rasterSource = (path: string): RasterSource => ({
  template: `${rasterFixture}/${path}`,
  tileSize: rasterTileSize,
  maxZoom: rasterZoom,
  maximumTiles: rasterCapacity,
  levelRule: params.get("levelRule") === "nearest" ? "nearest" : "at-most",
  texelUnits: params.get("texels") === "device" ? "device" : "css",
});
const rasterProtocol = params.get("rasterProtocol");
const baseImagery: RasterSource = earthImagery
  ? {
      template:
        showGlobeAssets && params.get("imagery") !== "local"
          ? georeferencedImagery
          : `${presidioData}/imagery/{z}/{x}/{y}.jpg`,
      tileSize: rasterTileSize,
      maxZoom: rasterZoom,
      maximumTiles: rasterCapacity,
      levelRule: "nearest",
    }
  : {
      ...rasterSource(
        rasterProtocol === "wms"
          ? "wms?SERVICE=WMS&REQUEST=GetMap&CRS=EPSG:3857&LAYERS=base&WIDTH=128&HEIGHT=128&FORMAT=image/png&BBOX={bbox-epsg-3857}"
          : rasterProtocol === "wmts"
            ? "wmts?SERVICE=WMTS&REQUEST=GetTile&TileMatrix={TileMatrix}&TileCol={TileCol}&TileRow={TileRow}"
            : "{z}.png?x={x}&y={y}",
      ),
      ...(rasterProtocol === "wmts"
        ? { matrixPrefix: "WebMercatorQuad:" }
        : {}),
      ...(rasterProtocol === "tms" ? { scheme: "tms" } : {}),
    };
const rasterSources: readonly RasterSource[] = earthImagery
  ? [
      { ...baseImagery, maxZoom: Math.min(8, rasterZoom), maximumTiles: 24 },
      baseImagery,
    ]
  : showOverlay
    ? [baseImagery, rasterSource("overlay.png")]
    : [baseImagery];
const RASTER_BACKGROUND = [64 / 255, 89 / 255, 115 / 255, 1] as const;
const showNavigation = scenario === "navigation";
let scheduledPaint = false;
let paintReady = false;
const schedulePaint = () => {
  if (!paintReady || scheduledPaint) return;
  scheduledPaint = true;
  requestAnimationFrame(() => {
    scheduledPaint = false;
    paint();
  });
};
const reportError = (error: unknown) => {
  document.body.dataset.error = String(
    error instanceof Error ? error.stack : error,
  );
  const alert = document.querySelector<HTMLElement>("#error")!;
  alert.textContent = error instanceof Error ? error.message : String(error);
  alert.hidden = false;
};
const fetchGeoid = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`Geoid grid returned HTTP ${response.status}`);
  return decodeGeoidGrid(await response.arrayBuffer());
};
const geoidUrl =
  earthImagery && showTerrain
    ? `${presidioData}/egm96-15.pgm`
    : showTerrain
      ? params.get("geoid")
      : null;
const geoid = geoidUrl
  ? await fetchGeoid(geoidUrl).catch((error: unknown) => {
      reportError(error);
      throw error;
    })
  : undefined;
const memory = createMemoryPool(
  sharedMemory || (coverageTransition && !rasterCoverage)
    ? {
        totalBytes: 160_000,
        transitionBytes: params.get("transition") === "1" ? 160_000 : 0,
      }
    : {},
);
const host = createSceneHost({
  container,
  memory,
  translucency: showSourceOver || showSplats ? "source-over" : undefined,
  // One geometry upload per frame leaves intermediate frames to inspect.
  maxUploadBytesPerFrame:
    Number(params.get("uploadSlice")) ||
    (rasterCoverage ? 65_536 : coverageTransition ? 30_000 : undefined),
  scheduleRender:
    streamedSurface ||
    rasterCoverage ||
    showRaster ||
    showTerrain ||
    showMesh ||
    showPoints ||
    showSplats
      ? schedulePaint
      : undefined,
});
const surfaceLayerOptions = {
  memory: host.memory,
  renderer: host.renderer,
  device: host.device,
  submissions: host.submissions,
  segments: SEGMENTS,
  capacity: coverageTransition
    ? Number(params.get("slots") ?? 5)
    : earthImagery
      ? 256
      : scenario === "budget" || sharedMemory
        ? 4
        : streamedSurface || showRaster
          ? 5
          : showTerrain
            ? 16
            : 1024,
  stitchLodEdges: showTerrain,
  capMode: params.get("cap") === "stretch" ? "stretch" : "flat",
  rasterLayers: rasterCoverage
    ? [{ tileSize: 128, capacity: 2, slotsPerPage: 1 }]
    : showRaster
      ? rasterSources.map(({ tileSize, maximumTiles }) => ({
          tileSize,
          capacity: maximumTiles,
          slotsPerPage: params.has("rasterPageSlots")
            ? Number(params.get("rasterPageSlots"))
            : undefined,
        }))
      : undefined,
} as const;
const layer = createSurfaceLayer(surfaceLayerOptions);
const secondLayer = sharedMemory
  ? createSurfaceLayer(surfaceLayerOptions)
  : undefined;

const hashNumber = (name: string, fallback: number) => {
  const value = Number(
    new URLSearchParams(window.location.hash.slice(1)).get(name),
  );
  return Number.isFinite(value) && window.location.hash.includes(`${name}=`)
    ? value
    : fallback;
};

const split = (id: string, patch: SurfacePatch): SurfaceEntry => ({
  id,
  patch,
  colorA: RED,
  colorB: BLUE,
  split: 0.5,
  checks: 0,
});

const addStockQuad = (
  corners: readonly Vec3[],
  color: readonly [number, number, number, number],
) => {
  const poly = vtkPolyData.newInstance();
  poly.getPoints().setData(Float64Array.from(corners.flat()), 3);
  poly.getPolys().setData(Uint32Array.of(4, 0, 1, 2, 3));
  const mapper = vtkMapper.newInstance();
  mapper.setInputData(poly);
  const actor = vtkActor.newInstance();
  actor.setMapper(mapper);
  actor.getProperty().setColor(color[0], color[1], color[2]);
  actor.getProperty().setOpacity(color[3]);
  actor.getProperty().setLighting(false);
  host.renderer.addActor(actor);
  return actor;
};

const setupSourceOver = () => {
  const crossing = params.get("crossing") === "1";
  const mesh = crossing
    ? addStockQuad(
        [
          [-1, -0.5, -0.4],
          [1, -0.5, 0.4],
          [1, 0.5, 0.4],
          [-1, 0.5, -0.4],
        ],
        [1, 0, 0, 0.5],
      )
    : undefined;
  const points = crossing
    ? [-0.5, -0.25, 0, 0.5, -0.25, 0, 0.5, 0.25, 0]
    : [-0.5, 0, 0, 0.5, 0, 0];
  const ridge: Vec3[] = crossing
    ? [
        [0.2, 0.08, 0.1],
        [0.8, 0.08, 0.1],
        [0.8, 0.5, 0.1],
        [0.2, 0.5, 0.1],
      ]
    : [
        [0.25, -0.25, 0.5],
        [0.75, -0.25, 0.5],
        [0.75, 0.25, 0.5],
        [0.25, 0.25, 0.5],
      ];
  addStockQuad(ridge, [0, 1, 0, 1]);
  const source = vtkPolyData.newInstance();
  source.getPoints().setData(Float32Array.from(points), 3);
  source.getPointData().addArray(
    vtkDataArray.newInstance({
      name: "rgba",
      numberOfComponents: 4,
      values: Float32Array.from(
        Array.from({ length: points.length / 3 }, () => [0, 0, 1, 0.5]).flat(),
      ),
    }),
  );
  const mapper = vtkPointGaussianMapper.newInstance({
    directColorArray: "rgba",
    emissive: false,
    scaleFactor: 0.08,
  });
  mapper.setInputData(source);
  const splats = vtkActor.newInstance();
  splats.setMapper(mapper);
  splats.setForceTranslucent(true);
  host.renderer.addActor(splats);
  let meshLast = false;
  return {
    camera: withCalibration(
      lookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], cameraOptions),
    ),
    setMeshLast(last: boolean) {
      if (!mesh || meshLast === last) return;
      meshLast = last;
      const actor = last ? mesh : splats;
      host.renderer.removeActor(actor);
      host.renderer.addActor(actor);
    },
  };
};

let stockAdded = false;
const addStockQuads = (tile: TileId) => {
  if (stockAdded) return;
  stockAdded = true;
  const rect = tileRectangle(tile);
  const middle = (rect.west + rect.east) / 2;
  const latitude = mercatorYToLatitude((tile.y + 0.5) / 2 ** tile.z);
  // A quad on each side of the middle meridian, built in doubles on the same
  // ground the surface probe uses, and handed to a stock vtk.js mapper.
  const g = (dLon: number, dLat: number) =>
    geodeticToScene(frame, {
      longitude: middle + dLon,
      latitude: latitude + dLat,
      height: 0,
    });
  const span = 5e-6;
  for (const [west, east, color] of [
    [-span, 0, RED],
    [0, span, BLUE],
  ] as const) {
    const corners = [
      g(west, -span),
      g(east, -span),
      g(east, span),
      g(west, span),
    ];
    addStockQuad(corners, color);
  }
};

const cameraOptions = {
  viewportCssPx: VIEWPORT,
  calibration: {
    viewportCssPx: [80, 80, 480, 320] as const,
    imageSizePx: [960, 640] as const,
    fx: 1000,
    fy: 660,
    cx: 300,
    cy: 220,
  },
};
const withCalibration = (camera: SceneCamera) => {
  const { eye, forward, up } = camera;
  const target: Vec3 = [
    eye[0] + forward[0],
    eye[1] + forward[1],
    eye[2] + forward[2],
  ];
  return lookAt(eye, target, up, cameraOptions);
};
const calibratedScene = (): SceneCamera => {
  const camera = lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], cameraOptions);
  if (!stockAdded) {
    stockAdded = true;
    addStockQuad(
      [
        [-3, -3, -0.1],
        [3, -3, -0.1],
        [3, 3, -0.1],
        [-3, 3, -0.1],
      ],
      RED,
    );
    addStockQuad(
      [
        [0.34, 0.34, 0],
        [0.46, 0.34, 0],
        [0.46, 0.46, 0],
        [0.34, 0.46, 0],
      ],
      BLUE,
    );
    container.addEventListener("click", (event) => {
      const rect = container.getBoundingClientRect();
      const ray = rayThroughCssPixel(
        camera,
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
      const t = -ray.origin[2] / ray.direction[2];
      const x = ray.origin[0] + ray.direction[0] * t;
      const y = ray.origin[1] + ray.direction[1] * t;
      const hit = document.querySelector<HTMLOutputElement>("#hit")!;
      hit.value =
        x >= 0.34 && x <= 0.46 && y >= 0.34 && y <= 0.46
          ? "Picked marker"
          : "No marker";
      hit.hidden = false;
    });
  }
  return camera;
};

if (
  coverageTransition ||
  streamedSurface ||
  showNavigation ||
  showRaster ||
  showTerrain
) {
  container.addEventListener("click", (event) => {
    const hit = document.querySelector<HTMLOutputElement>("#hit")!;
    const bounds = container.getBoundingClientRect();
    const picked = layer.pick(
      event.clientX - bounds.left,
      event.clientY - bounds.top,
    );
    if (showTerrain && picked) {
      const { height } = sceneToGeodetic(frame, picked.scenePoint);
      hit.value = `Ground ${Math.abs(height) < 0.005 ? "0.00" : height.toFixed(2)} m`;
    } else if (showNavigation && picked) {
      const { longitude, latitude } = sceneToGeodetic(frame, picked.scenePoint);
      hit.value = `Ground ${((latitude * 180) / Math.PI).toFixed(6)}, ${((longitude * 180) / Math.PI).toFixed(6)}`;
    } else {
      hit.value = picked ? `Ground zoom ${picked.patch.tile.z}` : "No ground";
    }
    hit.hidden = false;
  });
}

const presidio = geodeticFromDegrees(-122.473, 37.803, 32.39);
const frame = earthImagery ? createSceneFrame(presidio) : sceneFrame();
if (earthImagery) {
  container.classList.add("presidio");
  if (showGlobeAssets) document.body.classList.add("globe-assets-page");
  document.querySelector<HTMLElement>(
    showGlobeAssets ? "#globe-assets-credits" : "#presidio-credits",
  )!.hidden = false;
}
const sourceOver = showSourceOver ? setupSourceOver() : undefined;
const assetSite =
  showMesh && params.has("meshLon") && params.has("meshLat")
    ? geodeticFromDegrees(
        Number(params.get("meshLon")),
        Number(params.get("meshLat")),
        0,
      )
    : frame.origin;
const assetCamera =
  showMesh || showPoints || showSplats
    ? withCalibration(
        nadirCamera(frame, assetSite, Number(params.get("meshAltitude") ?? 30)),
      )
    : undefined;
const meshFootprint = showMesh ? params.get("meshFootprint") : null;
if (meshFootprint) {
  const [west, south, east, north] = meshFootprint.split(",").map(Number);
  if ([west, south, east, north].every(Number.isFinite)) {
    const edge = [
      [west!, south!],
      [east!, south!],
      [east!, north!],
      [west!, north!],
    ] as const;
    layer.setClipFootprints([
      {
        rings: [
          edge.map(
            ([lon, lat]) =>
              [(lon * Math.PI) / 180, (lat * Math.PI) / 180] as const,
          ),
        ],
      },
    ]);
  }
}
const { mesh, splats } =
  showMesh || showSplats
    ? await (async () => {
        const [
          {
            createWebGpuTiles3dMember,
            createGaussianContentAdapterFactory,
            createGaussianSortWorkerBackend,
          },
          { createEcefToEnuTransform },
        ] = await Promise.all([
          import("tiled-vtkjs/tiles3d/vtk"),
          import("tiled-vtkjs/tiles3d"),
        ]);
        const workers = createDecodeWorkers(host.memory.admission);
        const tilesetToScene = createEcefToEnuTransform(
          (frame.origin.longitude * 180) / Math.PI,
          (frame.origin.latitude * 180) / Math.PI,
          frame.origin.height,
        );
        const registrations: ReturnType<typeof host.addActorMember>[] = [];
        const register = (
          id: string,
          endpoint: string,
          adapter?: TileContentAdapterFactory,
        ) => {
          const member = createWebGpuTiles3dMember(
            host.memberContext(),
            {
              endpoint: new URL(endpoint, window.location.href).href,
              revision: "scene",
              maximumScreenSpaceErrorPx: Number(params.get("meshSse") ?? 2),
              tilesetToScene,
              wasm: decodeWasmUrls(),
              onError: reportError,
            },
            workers,
            adapter,
          );
          registrations.push(
            host.addActorMember(member, { id, qualityManaged: true }),
          );
          return member;
        };

        window.addEventListener(
          "pagehide",
          () => {
            for (const registration of registrations) registration.release();
            workers.dispose();
          },
          { once: true },
        );

        const mesh = showMesh
          ? register(
              "mesh",
              params.get("meshEndpoint") ??
                (showGlobeAssets
                  ? new URL("mesh", sampleAssets).href
                  : "/mesh-fixture"),
            )
          : undefined;
        const splats = showSplats
          ? register(
              "splats",
              params.get("splatEndpoint") ??
                (showGlobeAssets
                  ? new URL("splats", sampleAssets).href
                  : "/splat-fixture"),
              createGaussianContentAdapterFactory({
                backend: "webgpu",
                getWebGpuDevice: host.webGpuDevice,
                createSortBackend: (onIdleFailure) =>
                  createGaussianSortWorkerBackend(
                    new Worker(
                      new URL(
                        "../../../src/tiles3d/gaussianSort.worker.ts",
                        import.meta.url,
                      ),
                      { type: "module" },
                    ),
                    onIdleFailure,
                  ),
              }),
            )
          : undefined;
        return { mesh, splats };
      })()
    : {};
const pointCloud = showPoints
  ? await (async () => {
      const [
        { createPointCloudMember },
        { createCopcWorkerTileSource, createHttpTileSource },
      ] = await Promise.all([
        import("tiled-vtkjs/points/vtk"),
        import("tiled-vtkjs/points"),
      ]);
      const origin: Vec3 = [6378137, -2000000, 1000000];
      const isHttp = showSite || params.get("format") === "pct1";
      const source = isHttp
        ? createHttpTileSource({
            endpoint:
              params.get("pointEndpoint") ??
              (showGlobeAssets
                ? new URL("points", sampleAssets).href
                : "/point-fixture"),
            metadata: {
              pointCount: 25,
              bounds: {
                min: [origin[0] - 20, origin[1] - 20, origin[2]],
                max: [origin[0] + 20, origin[1] + 20, origin[2]],
              },
            },
          })
        : await createCopcWorkerTileSource({
            source: new URL(
              "/fixtures/multipage.copc.laz",
              window.location.href,
            ).href,
            admission: host.memory.admission,
            createWorker: () =>
              new Worker(new URL("../copc.worker.ts", import.meta.url), {
                type: "module",
              }),
            lazPerfWasmUrl: new URL("/laz-perf.wasm", window.location.href)
              .href,
          });
      const { bounds } = source.metadata();
      if (!bounds) throw new Error("Point source has no bounds");
      const cx = (bounds.min[0] + bounds.max[0]) / 2;
      const cy = (bounds.min[1] + bounds.max[1]) / 2;
      const cz = (bounds.min[2] + bounds.max[2]) / 2;
      const scale = showGlobeAssets ? 1 : 0.25;
      const member = createPointCloudMember(host.memberContext(), {
        source,
        presentation: showGlobeAssets
          ? {
              mode: "auto",
              userScale: 1,
              minDiameterCssPx: 0.25,
              maxDiameterCssPx: PCT1_DIAMETER_CSS_PX,
            }
          : { mode: "fixed", diameterCssPx: isHttp ? PCT1_DIAMETER_CSS_PX : 4 },
        adaptive: false,
        refinementCutoffPx: 0,
        selectionDelayMs: 0,
        onError: reportError,
      });
      const placement = [
        -scale,
        0,
        0,
        0,
        0,
        scale,
        0,
        0,
        0,
        0,
        scale,
        0,
        cx * scale - (showGlobeAssets ? 60 : 0),
        -cy * scale,
        (showGlobeAssets ? 20 : 15) - cz * scale,
        1,
      ];
      member.setModelMatrix(placement);
      const registration = host.addActorMember(member, { id: "points" });
      window.addEventListener(
        "pagehide",
        () => {
          registration.release();
          source.dispose?.();
        },
        { once: true },
      );
      return member;
    })().catch((error) => {
      reportError(error);
      throw error;
    })
  : undefined;

const pickAsset = (camera: SceneCamera, x: number, y: number) => {
  const actors = [
    ["Mesh", mesh],
    ["Point", pointCloud],
    ["Splat", splats],
  ] as const;
  let nearest:
    | { name: string; hit: Extract<MemberPickResult, { status: "hit" }> }
    | undefined;
  for (const [name, member] of actors) {
    const hit = member?.pick(camera, x, y);
    if (hit?.status !== "hit") continue;
    if (
      showSite &&
      name === "Point" &&
      hit.distancePx > PCT1_DIAMETER_CSS_PX / 2
    )
      continue;
    if (!nearest || hit.rayDepth < nearest.hit.rayDepth)
      nearest = { name, hit };
  }
  return nearest;
};

if (assetCamera) {
  container.addEventListener("click", (event) => {
    const bounds = container.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const camera = layer.presentedFrame()?.camera ?? assetCamera;
    const groundHit = layer.pick(x, y);
    const nearest = pickAsset(camera, x, y);
    const output = document.querySelector<HTMLOutputElement>("#hit")!;
    if (nearest && (!groundHit || nearest.hit.rayDepth < groundHit.rayDepth)) {
      const height = sceneToGeodetic(frame, nearest.hit.scenePoint).height;
      output.value = `${nearest.name} ${height.toFixed(2)} m`;
    } else if (groundHit) {
      const height = sceneToGeodetic(frame, groundHit.scenePoint).height;
      output.value = showSite
        ? `Ground ${Math.abs(height) < 0.005 ? "0.00" : height.toFixed(2)} m`
        : "Ground";
    } else {
      output.value = "No surface";
    }
    output.hidden = false;
  });
}
const terrainZoom = earthImagery ? 14 : showBathymetry ? 10 : 16;
let mixedTerrainEntries: SurfaceEntry[] = [];
const clipTerrainButton =
  document.querySelector<HTMLButtonElement>("#clip-terrain")!;
let clipTerrain = false;
const terrainCamera =
  showTerrain && !showSite && !showPresidio
    ? (() => {
        if (showBathymetry) {
          const { longitude, latitude } = frame.origin;
          const eye = geodeticToScene(frame, {
            longitude,
            latitude,
            height: -50,
          });
          const target = geodeticToScene(frame, {
            longitude: longitude + 38000 / (WGS84_A * Math.cos(latitude)),
            latitude,
            height: -300,
          });
          return lookAt(eye, target, [0, 0, 1], {
            viewportCssPx: VIEWPORT,
            verticalFov: Math.PI / 90,
            devicePixelRatio: window.devicePixelRatio,
          });
        }
        const clipsDateLine = showTerrainClip && params.get("dateLine") === "1";
        const tile = tileContaining(
          clipsDateLine ? Math.PI : frame.origin.longitude,
          clipsDateLine ? 0 : frame.origin.latitude,
          terrainZoom,
        );
        const bounds = tileRectangle(tile);
        const center = {
          longitude: clipsDateLine
            ? Math.PI
            : showMixedTerrain
              ? bounds.east
              : params.get("dem") === "seam"
                ? bounds.west
                : (bounds.west + bounds.east) / 2,
          latitude: mercatorYToLatitude(
            (tile.y + (showMixedTerrain ? 0.22 : 0.5)) / 2 ** tile.z,
          ),
          height: 0,
        };
        if (showMixedTerrain) {
          const gap =
            params.get("lodGap") === "0"
              ? 0
              : params.get("lodGap") === "2"
                ? 2
                : 1;
          const divisions = 2 ** gap;
          const fine = Array.from({ length: divisions }, (_, offset) => ({
            z: tile.z + gap,
            x: (tile.x + 1) * divisions,
            y: tile.y * divisions + offset,
          }));
          mixedTerrainEntries = [tile, ...fine].map((id) => ({
            ...split(
              tileKey(id),
              tessellatePatch(frame, id, {
                segments: SEGMENTS,
                height: () => (id === tile ? 20 : 50),
              }),
            ),
            colorA: RED,
            colorB: RED,
          }));
        }
        const corner = (e: number, n: number) =>
          geodeticToScene(frame, {
            longitude:
              center.longitude + e / (WGS84_A * Math.cos(center.latitude)),
            latitude: center.latitude + n / WGS84_A,
            height: Number(
              params.get("markerHeight") ?? (showMixedTerrain ? 30 : 10),
            ),
          });
        if (showTerrainClip) {
          const ring = (extent: number): SurfaceFootprint["rings"][number] => {
            const corners = [
              [-extent, -extent],
              [extent, -extent],
              [extent, extent],
              [-extent, extent],
              [-extent, -extent],
            ] as const;
            return corners.map(([e, n]) => [
              center.longitude + e / (WGS84_A * Math.cos(center.latitude)),
              center.latitude + n / WGS84_A,
            ]);
          };
          const footprint: SurfaceFootprint = {
            rings: [ring(clipsDateLine ? 6 : 5), ring(1.2)],
          };
          clipTerrainButton.hidden = false;
          clipTerrainButton.addEventListener("click", () => {
            clipTerrain = !clipTerrain;
            layer.setClipFootprints(clipTerrain ? [footprint] : []);
            schedulePaint();
          });
        }
        addStockQuad(
          [corner(-12, -12), corner(12, -12), corner(12, 12), corner(-12, 12)],
          BLUE,
        );
        if (showMixedTerrain && params.get("angle") === "low") {
          const eye = geodeticToScene(frame, {
            ...center,
            latitude: center.latitude - 120 / WGS84_A,
            height: 60,
          });
          const target = geodeticToScene(frame, { ...center, height: 35 });
          return lookAt(eye, target, [0, 0, 1], { viewportCssPx: VIEWPORT });
        }
        return nadirCamera(frame, center, showMixedTerrain ? 75 : 100);
      })()
    : undefined;
const terrainSensorCamera =
  showSite && !showGlobeAssets
    ? assetCamera
    : terrainNavigation && terrainCamera
      ? withCalibration(terrainCamera)
      : undefined;
let useTerrainSensor = false;
const globe = () =>
  globeCamera(
    frame,
    Number(params.get("lon") ?? -122.4194),
    Number(params.get("lat") ?? 37.7749),
    Number(params.get("alt") ?? 2e7),
  );
const presidioCamera = (): SceneCamera => {
  const viewportCssPx = [
    container.clientWidth,
    container.clientHeight,
  ] as const;
  const distance =
    (viewportCssPx[1] *
      1.5 *
      2 *
      Math.PI *
      WGS84_A *
      Math.cos(presidio.latitude)) /
    (512 * 2 ** 13.25);
  const pitch = (40 * Math.PI) / 180;
  return lookAt(
    [0, -distance * Math.sin(pitch), distance * Math.cos(pitch)],
    [0, 0, 0],
    [0, 1, 0],
    {
      viewportCssPx,
      verticalFov: 2 * Math.atan(1 / 3),
      devicePixelRatio: window.devicePixelRatio,
    },
  );
};
const rasterCamera = showPresidio
  ? presidioCamera()
  : showRaster
    ? { ...globe(), devicePixelRatio: window.devicePixelRatio }
    : undefined;
const navigation =
  showNavigation ||
  rasterNavigation ||
  terrainNavigation ||
  scenario === "globe"
    ? installGlobeNavigation({
        container,
        frame,
        layer,
        camera: showSite
          ? nadirCamera(frame, frame.origin, showGlobeAssets ? 450 : 2e7)
          : (terrainCamera ?? rasterCamera ?? globe()),
        terrainClearance: showTerrain,
        pickAsset: showSite
          ? (camera, x, y) => {
              const asset = pickAsset(camera, x, y);
              const ground = layer.pick(x, y);
              if (!asset || (ground && ground.rayDepth <= asset.hit.rayDepth))
                return undefined;
              const ray = rayThroughCssPixel(camera, x, y);
              return [
                ray.origin[0] + ray.direction[0] * asset.hit.rayDepth,
                ray.origin[1] + ray.direction[1] * asset.hit.rayDepth,
                ray.origin[2] + ray.direction[2] * asset.hit.rayDepth,
              ];
            }
          : undefined,
        schedulePaint,
        beginInteraction: host.beginInteraction,
        endInteraction: host.endInteraction,
      })
    : undefined;
const navigationControls = document.querySelector<HTMLElement>(
  "#navigation-controls",
)!;
if ((showNavigation || showSite) && navigation) {
  navigationControls.hidden = false;
  const site = {
    center: geodeticToScene(frame, frame.origin),
    radius: showGlobeAssets ? 130 : 50,
  };
  if (showGlobeAssets) {
    const diagnostics =
      document.querySelector<HTMLDetailsElement>("#globe-diagnostics")!;
    diagnostics.hidden = false;
    diagnostics.addEventListener("toggle", schedulePaint);
    const overview =
      document.querySelector<HTMLButtonElement>("#globe-overview")!;
    overview.hidden = false;
    overview.addEventListener("click", () =>
      navigation.flyTo({ ...site, radius: 6_000_000 }),
    );
    document.querySelector<HTMLAnchorElement>("#dataset-explorer")!.hidden =
      false;
  }
  document
    .querySelector("#fly-site")
    ?.addEventListener("click", () => navigation.flyTo(site));
  document
    .querySelector("#fit-site")
    ?.addEventListener("click", () => navigation.fit(site));
}
const cameraModeToggle = document.querySelector<HTMLButtonElement>(
  "#camera-mode-toggle",
)!;
if (terrainSensorCamera && navigation) {
  cameraModeToggle.hidden = false;
  cameraModeToggle.addEventListener("click", () => {
    useTerrainSensor = !useTerrainSensor;
    navigation.setEnabled(!useTerrainSensor);
    schedulePaint();
  });
}
const calibratedGlobe = () => withCalibration(globeCamera(frame, 0, 0, 1e6));
const fixtureSource: SurfaceGeometrySource = {
  describe: (tile) => tessellatePatch(frame, tile, { segments: SEGMENTS }),
  request: (tile) => ({
    lane: "network",
    async start(signal) {
      const url = new URL("../webgpu-fixtures/height.json", location.href);
      url.searchParams.set("tile", tileKey(tile));
      const response = await fetch(url, { signal });
      if (!response.ok)
        throw new Error(`Could not load surface tile ${tileKey(tile)}`);
      const body = await response.text();
      return {
        next: {
          lane: "compute",
          start() {
            const { height } = JSON.parse(body);
            if (!Number.isFinite(height))
              throw new Error("Invalid surface height");
            return {
              value: tessellatePatch(frame, tile, {
                segments: SEGMENTS,
                height: () => height,
              }),
            };
          },
        },
      };
    },
  }),
};
const streamedCamera = streamedSurface ? calibratedGlobe() : undefined;
const manualSurface =
  showMixedTerrain ||
  new Set([
    "calibrated",
    "coverage-transition",
    "depth",
    "precision",
    "replacement",
    "shared-memory",
    "source-over",
  ]).has(scenario);
const surface = manualSurface
  ? undefined
  : createSurfaceMember(host.memberContext(), {
      frame,
      geometry: { segments: SEGMENTS, dataError: fixtureDataError },
      maximumPatches: surfaceLayerOptions.capacity,
      rendererBytes: layer.capacityBytes(),
      refineForImagery: showGlobeAssets,
      presentedPatches: earthImagery
        ? () => layer.presentedFrame()?.entries.map(({ patch }) => patch) ?? []
        : undefined,
      ...(showRaster
        ? {
            ...(earthImagery
              ? {}
              : {
                  maximumZoom: Number(params.get("geometryZoom") ?? rasterZoom),
                  maximumErrorCssPx: 0.01,
                }),
            rasterLayers: rasterSources,
          }
        : {}),
      ...(streamedSurface
        ? { source: fixtureSource, maximumZoom: 1, maximumErrorCssPx: 0.01 }
        : {}),
      ...(showTerrain
        ? {
            maximumZoom: earthImagery ? terrainZoom + 2 : terrainZoom,
            maximumDataZoom: terrainZoom,
            ...(showBathymetry ? { maximumErrorCssPx: 0.01 } : {}),
            source: createTerrainSurfaceSource(frame, {
              template: earthImagery
                ? `${presidioData}/terrain/{z}/{x}/{y}.png`
                : `../webgpu-fixtures/terrain/${params.get("dem") ?? "ridge"}.png?z={z}&x={x}&y={y}`,
              tileSize: earthImagery ? 256 : 64,
              encoding:
                params.get("dem") === "rgb" ? "terrain-rgb" : "terrarium",
              maxZoom: terrainZoom,
              minimumHeight:
                (earthImagery ? -350 : showBathymetry ? -300 : 0) +
                (geoid?.minimumOffset ?? 0),
              maximumHeight:
                (earthImagery ? 400 : showClearance ? 80 : 50) +
                (geoid?.maximumOffset ?? 0),
              finestError: earthImagery ? 3 : 2,
              exaggeration: {
                scale: Number(params.get("exaggeration") ?? 1),
                relativeHeight: 0,
              },
              segments: SEGMENTS,
              reference: geoid
                ? { kind: "orthometric", geoidOffset: geoid.offsetAt }
                : { kind: "ellipsoidal" },
            }),
          }
        : {}),
      ...(scenario === "budget"
        ? { maximumZoom: 10, maximumErrorCssPx: 0.000001 }
        : {}),
      ...(scenario === "source-limit"
        ? { maximumDataZoom: 0, maximumZoom: 14 }
        : {}),
    });

if (surface) {
  host.addMember(
    surface,
    layer,
    ({ drawn, rasterLayers, rasterTargets }) => {
      layer.setEntries(
        drawn.map((patch) => {
          const color = showRaster
            ? RASTER_BACKGROUND
            : showTerrain
              ? ([0.15, 0.65, 0.2, 1] as const)
              : streamedSurface
                ? patch.tile.z === 0
                  ? RED
                  : BLUE
                : tileColor(patch.tile);
          return {
            id: tileKey(patch.tile),
            patch,
            colorA: color,
            colorB: color,
            split: 1,
            checks: streamedSurface || showRaster || showTerrain ? 0 : 4,
          };
        }),
        rasterLayers,
        rasterTargets,
      );
    },
    { id: "surface", qualityManaged: true },
  );
} else {
  host.addLayer(layer);
}
if (surface && showRaster && params.get("sources") === "1") {
  const controls = document.querySelector<HTMLLabelElement>(
    "#raster-source-controls",
  )!;
  const select = controls.querySelector("select")!;
  const sources = new Map([
    ["original", baseImagery],
    ["alternate", rasterSource("overlay.png?source=alternate")],
    ["survey", rasterSource("1.png?source=survey")],
  ]);
  controls.hidden = false;
  select.addEventListener("change", () => {
    const source = sources.get(select.value);
    if (source) surface.setRasterSource(0, source);
  });
}
if (secondLayer) host.addLayer(secondLayer);

const cache = new Map<string, SurfacePatch>();
const patchFor = (tile: TileId) => {
  const key = tileKey(tile);
  let patch = cache.get(key);
  if (!patch)
    cache.set(
      key,
      (patch = tessellatePatch(frame, tile, {
        segments: SEGMENTS,
        dataError: fixtureDataError,
      })),
    );
  return patch;
};

const rasterCoverageImages = (() => {
  if (!rasterCoverage) return [];
  const make = (x: number, y: number, rgba: readonly number[]): RasterImage => {
    const pixels = new Uint8Array(128 * 128 * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set(rgba, i);
    return { tile: { z: 1, x, y }, size: 128, pixels };
  };
  return [
    make(0, 0, [24, 196, 68, 255]),
    make(1, 0, [221, 172, 42, 255]),
    make(0, 1, [20, 60, 219, 255]),
    make(0, 0, [170, 42, 206, 255]),
  ];
})();

type Prepared = {
  camera: SceneCamera;
  entries: SurfaceEntry[];
  report: Record<string, unknown>;
  imagery?: readonly RasterImage[];
};

const prepare = (): Prepared => {
  sourceOver?.setMeshLast(hashNumber("meshLast", 0) === 1);
  const fixtureCamera =
    sourceOver?.camera ??
    (showSite
      ? useTerrainSensor
        ? terrainSensorCamera
        : navigation?.camera()
      : assetCamera) ??
    streamedCamera ??
    (rasterNavigation ? navigation?.camera() : rasterCamera) ??
    (useTerrainSensor ? terrainSensorCamera : undefined) ??
    (terrainNavigation ? navigation?.camera() : terrainCamera);
  if (fixtureCamera)
    return { camera: fixtureCamera, entries: mixedTerrainEntries, report: {} };
  if (coverageTransition) {
    const root = { z: 0, x: 0, y: 0 };
    if (rasterCoverage) {
      const step = hashNumber("step", 0);
      return {
        camera: calibratedGlobe(),
        entries: tileChildren(root).map((tile) => ({
          ...split(tileKey(tile), patchFor(tile)),
          colorA: RASTER_BACKGROUND,
          colorB: RASTER_BACKGROUND,
        })),
        imagery: [
          rasterCoverageImages[1]!,
          rasterCoverageImages[step === 0 ? 0 : step === 1 ? 2 : 3]!,
        ],
        report: {},
      };
    }
    const refined = hashNumber("refined", 0) === 1;
    return {
      camera: calibratedGlobe(),
      entries: (refined ? tileChildren(root) : [root]).map((tile) => ({
        ...split(tileKey(tile), patchFor(tile)),
        colorA: refined ? BLUE : RED,
        colorB: refined ? BLUE : RED,
      })),
      report: {},
    };
  }
  if (secondLayer) {
    const { frame, tile, patch, camera } = precisionScene(19, 0);
    const higher = tessellatePatch(frame, tile, {
      segments: SEGMENTS,
      height: () => 0.005,
    });
    secondLayer.setEntries([{ ...split("higher", higher), colorA: BLUE }]);
    const handOver = hashNumber("secondary", 0) === 1;
    return {
      camera,
      entries: handOver ? [] : [{ ...split("lower", patch), colorB: RED }],
      report: {},
    };
  }
  if (scenario === "calibrated") {
    return { camera: calibratedScene(), entries: [], report: {} };
  }
  if (scenario === "replacement") {
    const { patch, camera } = precisionScene(19, 0);
    const height = hashNumber("height", 0);
    const offsets = patch.offsets.map((value, i) =>
      i % 4 === 3 ? value : value - height * camera.forward[i % 4]!,
    );
    return {
      camera,
      entries: [split("probe", { ...patch, offsets })],
      report: {},
    };
  }
  if (scenario === "precision") {
    const zoom = Number(params.get("z") ?? 19);
    const { patch, camera, tile } = precisionScene(
      zoom,
      hashNumber("offset", 0),
    );
    if (params.get("stock") === "1") {
      addStockQuads(tile);
      return { camera, entries: [], report: {} };
    }
    return { camera, entries: [split("probe", patch)], report: {} };
  }
  if (scenario === "depth") {
    const { ground, raised, camera } = depthScene();
    return {
      camera,
      entries: [
        { ...split("ground", ground), colorB: RED },
        { ...split("raised", raised), colorA: BLUE },
      ],
      report: {},
    };
  }
  return { camera: navigation?.camera() ?? globe(), entries: [], report: {} };
};

const resetDeviceButton =
  document.querySelector<HTMLButtonElement>("#reset-device")!;
if (showRaster && params.get("resetDevice") === "1") {
  resetDeviceButton.hidden = false;
  resetDeviceButton.addEventListener("click", () => {
    resetDeviceButton.textContent = "Recreating renderer";
    resetDeviceButton.disabled = true;
    host.requestDeviceReset();
  });
}

let painting = false;
let repaint = false;
const paint = async () => {
  if (painting) {
    repaint = true;
    return;
  }
  painting = true;
  try {
    const hash = window.location.hash;
    const { camera, entries, imagery, report } = prepare();
    host.setCamera(camera);
    if (!surface) layer.setEntries(entries, imagery ? [imagery] : undefined);
    let result = await host.renderFrame();
    // Draw until every queued upload has landed, bounded so a stuck queue
    // shows up as a failure instead of a hang.
    if (earthImagery || rasterCoverage) {
      if (result.uploadsPending) schedulePaint();
    } else if (!coverageTransition) {
      for (let i = 0; i < 64 && result.uploadsPending; i += 1) {
        await new Promise(requestAnimationFrame);
        result = await host.renderFrame();
      }
      result = await host.renderFrame();
    }
    const selection = surface?.drawSet();
    document.body.dataset.report = JSON.stringify({
      ...report,
      ...(selection
        ? {
            drawn: selection.drawn.length,
            visited: selection.visited,
            frustumCulled: selection.frustumCulled,
            horizonCulled: selection.horizonCulled,
            deepestZoom: Math.max(
              ...selection.drawn.map((patch) => patch.tile.z),
            ),
          }
        : {}),
      drawnPatches: layer.presentedFrame()?.entries.length ?? 0,
      residentBytes: result.residentBytes,
      uploadsPending: result.uploadsPending,
      adapter: await host.adapterInfo(),
    });
    if (terrainSensorCamera) {
      const calibrated = camera === terrainSensorCamera;
      const status = document.querySelector<HTMLOutputElement>("#camera-mode")!;
      status.value = calibrated ? "Calibrated camera" : "Free navigation";
      status.hidden = false;
      cameraModeToggle.textContent = calibrated
        ? "Resume free navigation"
        : "Use calibrated camera";
    }
    if (showNavigation || terrainNavigation || rasterNavigation) {
      const status =
        document.querySelector<HTMLOutputElement>("#navigation-status")!;
      const view = layer.presentedFrame()?.camera ?? camera;
      const { height } = sceneToGeodetic(frame, view.eye);
      const normal = sceneUp(frame, view.eye);
      const right = cameraRight(view);
      const roll = Math.asin(
        Math.min(
          1,
          Math.abs(
            right[0] * normal[0] + right[1] * normal[1] + right[2] * normal[2],
          ),
        ),
      );
      if (terrainNavigation || rasterNavigation) status.style.top = "1.75rem";
      status.value = `Altitude ${height.toFixed(3)} m | Roll ${((roll * 180) / Math.PI).toFixed(3)} deg`;
      status.hidden = false;
    }
    if (showSite) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      const drawn = layer.presentedFrame()?.entries ?? [];
      const ready =
        drawn.some(({ rasterTile }) => rasterTile) &&
        (mesh?.stats().renderer.drawnTiles ?? 0) > 0 &&
        (pointCloud?.stats().renderer.drawnPoints ?? 0) > 0 &&
        (!showSplats || (splats?.stats().renderer.drawnTiles ?? 0) > 0);
      status.value = ready ? "Site ready" : "Loading site";
      status.hidden = false;
    }
    if (showGlobeAssets) {
      const diagnostics =
        document.querySelector<HTMLDetailsElement>("#globe-diagnostics")!;
      const details = document.querySelector<HTMLElement>(
        "#globe-memory-stats",
      )!;
      if (diagnostics.open) {
        const datasets = [
          ["mesh", "Mesh tiles", mesh],
          ["points", "Point cloud", pointCloud],
          ["splats", "Gaussian splats", splats],
        ] as const;
        const totals = host.memory.stats();
        document.querySelector<HTMLOutputElement>(
          "#globe-memory-summary",
        )!.value =
          `Renderer memory ${(totals.rendererBytes / 1048576).toFixed(1)} MB · Budget ${(totals.totalBytes / 1048576).toFixed(1)} MB`;
        renderDiagnostics(
          details,
          {
            coordinator: host.diagnostics(),
            rows: datasets.flatMap(([id, label, member]) =>
              member ? [{ id, label, stats: member.stats() }] : [],
            ),
            frameMs:
              result.cpuPrepareMs + result.cpuSubmitMs + result.queueWaitMs,
            rendererName: "WebGPU",
            textureFormat: "rgba8unorm",
          },
          Object.fromEntries(
            datasets.map(([id]) => [
              id,
              document.querySelector<HTMLElement>(`#globe-${id}-stats`)!,
            ]),
          ),
        );
      }
    }
    if (mesh && !showSite) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      const count = mesh.stats().renderer.drawnTiles;
      status.value = count
        ? `Mesh ready (${count} ${count === 1 ? "tile" : "tiles"})`
        : "Loading mesh";
      status.hidden = false;
    }
    if (splats && !showSite) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      status.value = splats.stats().renderer.drawnTiles
        ? "Splats ready"
        : "Loading splats";
      status.hidden = false;
    }
    if (pointCloud && !showSite) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      const count = pointCloud.stats().renderer.drawnPoints;
      status.value = count ? `${count} points` : "Loading points";
      status.hidden = false;
    }
    if (showTerrainClip) {
      clipTerrainButton.textContent = clipTerrain
        ? "Restore terrain"
        : "Clip terrain";
    }
    if (showTerrain && !showSite) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      const drawn = layer.presentedFrame()?.entries ?? [];
      const levels = drawn.map(({ patch }) => patch.tile.z);
      const maximum = Math.max(...levels);
      const minimum = Math.min(...levels);
      status.value = !levels.length
        ? "Loading terrain"
        : showMixedTerrain && minimum < maximum
          ? `Terrain z${minimum} to z${maximum}`
          : `Terrain z${maximum}`;
      status.hidden = false;
    }
    if (showRaster && !showSite) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      const entries = layer.presentedFrame()?.entries ?? [];
      const zooms = entries.flatMap(({ rasterTile }) =>
        rasterTile ? [rasterTile.z] : [],
      );
      if (showPresidio) {
        const loading =
          result.uploadsPending ||
          (surface?.governorInputs().work.operations ?? 0) > 0;
        const detail = selection?.rasterLayers?.[1] ?? [];
        status.value = detail.length
          ? `Presidio imagery z${Math.max(...detail.map(({ tile }) => tile.z))}${loading ? " loading" : ""}`
          : "Loading Presidio";
        status.hidden = false;
      } else if (zooms.length) {
        const loading = selection?.rasterPending || result.uploadsPending;
        status.value = `Imagery z${Math.min(...zooms)}${loading ? " loading" : ""}`;
        status.hidden = false;
      }
    }
    if (streamedSurface) {
      const status =
        document.querySelector<HTMLOutputElement>("#surface-status")!;
      const entries = layer.presentedFrame()?.entries;
      status.value = entries?.some(({ patch }) => patch.tile.z > 0)
        ? "Detailed surface"
        : entries?.length
          ? "Surface overview"
          : "Loading surface";
      status.hidden = false;
    }
    if (resetDeviceButton.disabled && !result.uploadsPending) {
      resetDeviceButton.disabled = false;
      resetDeviceButton.textContent = "Renderer recreated";
    }
    document.body.dataset.frame = String(result.frame);
    document.body.dataset.hash = hash;
  } catch (error) {
    reportError(error);
  } finally {
    painting = false;
    if (repaint) {
      repaint = false;
      schedulePaint();
    }
  }
};

if (earthImagery && navigation) {
  const resize = () =>
    navigation.resizePerspective(
      [container.clientWidth, container.clientHeight],
      window.devicePixelRatio,
    );
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  window.addEventListener("resize", resize);
  window.addEventListener(
    "pagehide",
    () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
    },
    { once: true },
  );
}
window.addEventListener("hashchange", paint);
paintReady = true;
paint();

import { decodeAssets } from "tiled-vtkjs/assets";
import { createStreamingScene, globe, terrainRgb } from "tiled-vtkjs/scene";
import { decodeGeoidGrid, type RasterSource } from "tiled-vtkjs/surface";
import {
  createSceneFrame,
  geodeticFromDegrees,
  lookAt,
  type Vec3,
} from "tiled-vtkjs/webgpu";
import type { GeodeticRectangle } from "../../../src/core/webMercator";
import { createEcefToEnuTransform } from "../../../src/tiles3d/rtc";
import { loadLuxembourgTerrain } from "./luxembourgTerrain";
import { AMSTERDAM } from "./places";
import { AUTZEN, LUXEMBOURG_CITY } from "./pointPlaces";

export type MapRegion =
  | "amsterdam"
  | "jastrzebia-gora"
  | "luxembourg"
  | "united-states";

type RasterSourceDefinition = Omit<RasterSource, "maximumTiles">;

const globalImagery: RasterSourceDefinition = {
  template:
    "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg",
  tileSize: 256,
  maxZoom: 14,
  attribution: {
    text: "EOxCloudless by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2016)",
    url: "https://maps.eox.at/",
  },
};

const regionalRaster = (
  template: string,
  [west, south, east, north]: readonly [number, number, number, number],
): RasterSourceDefinition => {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const coverage: GeodeticRectangle = {
    west: radians(west),
    south: radians(south),
    east: radians(east),
    north: radians(north),
  };
  return {
    template,
    tileSize: 256,
    minZoom: 11,
    maxZoom: 19,
    coverage,
  };
};

const regionalWms = (
  endpoint: string,
  layer: string,
  bounds: Parameters<typeof regionalRaster>[1],
) =>
  regionalRaster(
    `${endpoint}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layer}&STYLES=&CRS=EPSG:3857&FORMAT=image/png&TRANSPARENT=TRUE&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}`,
    bounds,
  );

const presets = {
  luxembourg: {
    origin: LUXEMBOURG_CITY.origin,
    distance: 1100,
    source: {
      ...regionalRaster(
        "https://wmts1.geoportail.lu/opendata/wmts/ortho_latest/GLOBAL_WEBMERCATOR_4_V3/{z}/{x}/{y}.jpeg",
        [5.72, 49.43, 6.54, 50.19],
      ),
      minZoom: 13,
    },
    provider: "Luxembourg aerial imagery",
    credit:
      "https://data.public.lu/en/datasets/bd-l-ortho-webservices-wms-et-wmts/",
  },
  "united-states": {
    origin: AUTZEN.origin,
    distance: 1100,
    source: {
      template:
        "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}",
      tileSize: 256,
      minZoom: 11,
      maxZoom: 16,
      coverage: {
        west: -Math.PI,
        south: Math.PI / 12,
        east: -Math.PI / 3,
        north: Math.PI / 3,
      },
    } satisfies RasterSourceDefinition,
    provider: "USGS aerial imagery",
    credit:
      "https://www.usgs.gov/programs/national-geospatial-program/national-map",
  },
  amsterdam: {
    origin: [
      AMSTERDAM.longitude,
      AMSTERDAM.latitude,
      AMSTERDAM.napZeroHeight,
    ] as const,
    distance: AMSTERDAM.viewDistance,
    source: regionalWms(
      "https://service.pdok.nl/hwh/luchtfotorgb/wms/v1_0",
      "Actueel_orthoHR",
      [3.17, 50.57, 7.49, 53.64],
    ),
    provider: "PDOK aerial imagery",
    credit:
      "https://www.pdok.nl/introductie/-/article/pdok-luchtfoto-rgb-open-",
  },
  "jastrzebia-gora": {
    origin: [18.31, 54.83, 0] as const,
    distance: 6000,
    source: {
      ...regionalWms(
        "https://mapy.geoportal.gov.pl/wss/service/PZGIK/ORTO/WMS/StandardResolution",
        "Raster",
        [14.07, 49, 24.15, 54.85],
      ),
      // The service encodes uncovered coastal areas as opaque black.
      noDataRgb: [0, 0, 0],
    } satisfies RasterSourceDefinition,
    provider: "GUGiK orthophotomap",
    credit: "https://www.geoportal.gov.pl/en/data/orthophotomap-orto/",
  },
} as const;

export const createExplorerBasemap = async (
  initialLocation: {
    readonly region: MapRegion;
    readonly origin?: Vec3;
  } | null,
  container: HTMLElement,
  cacheBytes: number | undefined,
  onError: (error: unknown) => void,
  onCoordinateMode: (mapped: boolean) => void,
  basemapEnabled: boolean,
) => {
  const [response, sampleLuxembourgTerrain] = await Promise.all([
    fetch(new URL("./egm96-15.pgm", import.meta.url)),
    loadLuxembourgTerrain(),
  ]);
  if (!response.ok)
    throw new Error(`Elevation datum grid returned HTTP ${response.status}`);
  const geoid = decodeGeoidGrid(await response.arrayBuffer());
  let region = initialLocation?.region ?? "luxembourg";
  const preset = presets[region];
  let georeferenced = initialLocation !== null;
  const [longitude, latitude, height] =
    initialLocation?.origin ?? preset.origin;
  const frame = createSceneFrame(
    geodeticFromDegrees(longitude, latitude, height),
  );
  const ecefToScene = createEcefToEnuTransform(longitude, latitude, height);
  const regionalSource = ({
    source,
    provider,
    credit,
  }: (typeof presets)[MapRegion]): RasterSource => ({
    ...source,
    maximumTiles: 256,
    attribution: { text: provider, url: credit },
  });
  const viewport = () =>
    [
      Math.max(1, container.clientWidth),
      Math.max(1, container.clientHeight),
    ] as const;
  const verticalFov = Math.PI / 4;
  const initialCamera = lookAt(
    [0, -preset.distance * 0.25, preset.distance],
    [0, 0, 0],
    [0, 1, 0],
    {
      viewportCssPx: viewport(),
      verticalFov,
      devicePixelRatio: window.devicePixelRatio,
    },
  );
  const scene = await createStreamingScene({
    container,
    frame,
    memory: cacheBytes === undefined ? undefined : { cacheBytes },
    assets: decodeAssets({
      base: window.location.origin + "/",
      tilesetWorker: "tiles3d-decode-worker.js",
    }),
    initialCamera,
    onError,
  });
  const { host, navigation, invalidate: scheduleRender } = scene;
  const registration = scene.add(
    globe({
      terrain: terrainRgb({
        url: "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
        encoding: "terrarium",
        maxZoom: 12,
        minimumHeight: -11_000 + geoid.minimumOffset,
        maximumHeight: 8_850 + geoid.maximumOffset,
        finestError: 3,
        reference: { kind: "orthometric", geoidOffset: geoid.offsetAt },
        sampleOverlay: sampleLuxembourgTerrain,
        attribution: {
          text: "Terrain Tiles",
          url: "https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
        },
      }),
      imagery: [
        { ...globalImagery, maximumTiles: 128 },
        regionalSource(preset),
      ],
    }),
    "basemap",
  );
  registration.setVisible(basemapEnabled && georeferenced);
  const { member, layer, setImagery } = await registration.ready;
  let paintCount = 0;
  let lastFrame = 0;
  let rendererName = "WebGPU";
  const toggle = document.querySelector<HTMLInputElement>("#show-basemap")!;
  const status = document.querySelector<HTMLOutputElement>("#basemap-status")!;
  const controls = document.querySelector<HTMLElement>("#basemap-controls")!;
  controls.hidden = !basemapEnabled;
  const credit = document.createElement("aside");
  credit.className = "basemap-credit";
  credit.setAttribute("aria-label", "Imagery attribution");
  container.append(credit);
  scene.onAttributionsChanged((values) => {
    const nodes = values.flatMap(({ text, url }, i) => {
      const item = document.createElement(url ? "a" : "span");
      item.textContent = text;
      if (item instanceof HTMLAnchorElement && url) item.href = url;
      return i ? [document.createTextNode(" · "), item] : [item];
    });
    credit.replaceChildren(...nodes);
  });
  scene.onFrame((_camera, report) => {
    paintCount = report.frame;
    lastFrame = report.cpuPrepareMs + report.cpuSubmitMs;
    container.dataset.sceneFrame = String(report.frame);
    container.dataset.scenePending = "true";
    queueMicrotask(() =>
      requestAnimationFrame(() => {
        if (
          paintCount === report.frame &&
          !scene.stats().loop?.running &&
          !host.diagnostics().workPending
        )
          container.dataset.scenePending = "false";
      }),
    );
    rendererName = ["WebGPU", host.device()?.adapterInfo?.vendor]
      .filter(Boolean)
      .join(" · ");
    if (!basemapEnabled || !toggle.checked || !georeferenced) return;
    status.setAttribute(
      "aria-busy",
      String(member.workInputs().work.operations > 0 || report.uploadsPending),
    );
    status.value = member.drawSet().rasterLayers.some((images) => images.length)
      ? ""
      : "Loading basemap";
  });
  const syncBasemap = () => {
    registration.setVisible(basemapEnabled && toggle.checked && georeferenced);
    toggle.disabled = !georeferenced;
    credit.hidden = !basemapEnabled || !toggle.checked || !georeferenced;
    status.value = !georeferenced
      ? "Local coordinates"
      : toggle.checked
        ? "Loading basemap"
        : "Basemap off";
    status.setAttribute("aria-busy", String(toggle.checked && georeferenced));
    scheduleRender();
  };
  toggle.addEventListener("change", syncBasemap);
  syncBasemap();

  const setRegion = (next: MapRegion | null) => {
    const needsSync = (next !== null) !== georeferenced;
    georeferenced = next !== null;
    if (next && next !== region) {
      region = next;
      setImagery(1, regionalSource(presets[region]));
    }
    if (needsSync) {
      onCoordinateMode(georeferenced);
      syncBasemap();
    }
  };

  const lookAtExtent = (
    center: Vec3,
    distance: number,
    next: MapRegion | null,
  ) => {
    setRegion(next);
    navigation.fit(
      { center, radius: distance * Math.sin(verticalFov / 2) },
      georeferenced,
      next === "luxembourg" ? Math.PI / 4 : 0,
    );
  };
  const frameVisible = () => {
    const bounds = host.renderer.computeVisiblePropBounds();
    if (!bounds || bounds[0] > bounds[1]) return false;
    const center: Vec3 = [
      (bounds[0] + bounds[1]) / 2,
      (bounds[2] + bounds[3]) / 2,
      (bounds[4] + bounds[5]) / 2,
    ];
    const radius =
      Math.hypot(
        bounds[1] - bounds[0],
        bounds[3] - bounds[2],
        bounds[5] - bounds[4],
      ) / 2;
    if (!Number.isFinite(radius) || radius <= 0) return false;
    lookAtExtent(center, radius * 2.8, georeferenced ? region : null);
    return true;
  };
  return {
    host,
    add: scene.add,
    ecefToScene,
    camera: navigation.camera,
    animating: navigation.animating,
    setCamera(eye: Vec3, target: Vec3, up: Vec3) {
      navigation.setCamera(
        lookAt(eye, target, up, {
          viewportCssPx: viewport(),
          verticalFov,
          devicePixelRatio: window.devicePixelRatio,
        }),
      );
    },
    onFrame: scene.onFrame,
    paintCount: () => paintCount,
    frameLoopStats: () => scene.stats().loop,
    scheduleRender,
    onPresentation: scene.onPresentation,
    renderPending: () => scene.stats().loop?.running ?? false,
    lastFrameMs: () => lastFrame,
    diagnostics: () => ({
      residentBytes: layer.residentBytes(),
      drawnPatches: layer.presentedFrame()?.entries.length ?? 0,
    }),
    rendererName: () => rendererName,
    lookAt: lookAtExtent,
    frameVisible,
    setRegion,
    dispose() {
      toggle.removeEventListener("change", syncBasemap);
      credit.remove();
      scene.dispose();
    },
  };
};

import {
  createSceneFrame,
  createSceneHost,
  createSurfaceLayer,
  createSurfaceMember,
  geodeticFromDegrees,
  geodeticToScene,
  sceneToGeodetic,
  lookAt,
  type RasterSource,
  type Vec3,
} from "../../../src/webgpu";
import type { MemoryPool } from "../../../src/core/memoryPool";
import { tileKey, type GeodeticRectangle } from "../../../src/core/webMercator";
import { createEcefToEnuTransform } from "../../../src/tiles3d/rtc";
import { installGlobeNavigation } from "../webgpu/navigation";
import { FREEMAN_MAP_ORIGIN } from "./freeman";
import { AMSTERDAM, PLACES } from "./places";
import { AUTZEN, hostedPointPlaces, LUXEMBOURG_CITY } from "./pointPlaces";

export type MapRegion =
  | "amsterdam"
  | "jastrzebia-gora"
  | "luxembourg"
  | "united-states";

const globalImagery: RasterSource = {
  template:
    "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg",
  tileSize: 256,
  maxZoom: 14,
  maximumTiles: 48,
  levelRule: "nearest",
};

const regionalRaster = (
  template: string,
  [west, south, east, north]: readonly [number, number, number, number],
): RasterSource => {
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
    maximumTiles: 64,
    levelRule: "nearest",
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
      maximumTiles: 64,
      levelRule: "nearest",
      coverage: {
        west: -Math.PI,
        south: Math.PI / 12,
        east: -Math.PI / 3,
        north: Math.PI / 3,
      },
    } satisfies RasterSource,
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
    } satisfies RasterSource,
    provider: "GUGiK orthophotomap",
    credit: "https://www.geoportal.gov.pl/en/data/orthophotomap-orto/",
  },
} as const;

// Place the drape below the local vertical datum at each sample site. The
// transition to the surrounding ellipsoid lies outside the sample footprints.
const siteHeights = [
  {
    longitude: FREEMAN_MAP_ORIGIN[0],
    latitude: FREEMAN_MAP_ORIGIN[1],
    height: FREEMAN_MAP_ORIGIN[2] - 6,
  },
  ...hostedPointPlaces.map(
    ({ origin: [longitude, latitude, datum], ground, scale }) => ({
      longitude,
      latitude,
      height: datum + ground * scale,
    }),
  ),
  ...PLACES.map(({ longitude, latitude, napZeroHeight }) => ({
    longitude,
    latitude,
    height: napZeroHeight - 3,
  })),
];
const groundHeightAt = (longitude: number, latitude: number): number => {
  const degrees = 180 / Math.PI;
  let height = 0;
  for (const site of siteHeights) {
    const distance = Math.hypot(
      (longitude * degrees - site.longitude) * Math.cos(latitude),
      latitude * degrees - site.latitude,
    );
    if (distance < 0.06)
      height += site.height * Math.min(1, (0.06 - distance) / 0.03);
  }
  return height;
};

export const createExplorerBasemap = (
  initialRegion: MapRegion,
  container: HTMLElement,
  memory: MemoryPool,
  onError: (error: unknown) => void,
  onCoordinateMode: (mapped: boolean) => void,
) => {
  const preset = presets[initialRegion];
  let region = initialRegion;
  let georeferenced = true;
  const [longitude, latitude, height] = preset.origin;
  const frame = createSceneFrame(
    geodeticFromDegrees(longitude, latitude, height),
  );
  const ecefToScene = createEcefToEnuTransform(longitude, latitude, height);
  const rasterLayers = [globalImagery, preset.source];
  const presentation = new Set<(timestamp: number) => void>();
  let scheduled = 0;
  let drawing: Promise<void> | undefined;
  let nextFrame = false;
  let disposed = false;
  let lastFrame = 0;
  let rendererName = "WebGPU";
  const scheduleRender = () => {
    if (disposed) return;
    if (drawing) {
      nextFrame = true;
      return;
    }
    if (scheduled) return;
    scheduled = requestAnimationFrame(() => {
      scheduled = 0;
      host.setCamera(navigation.camera());
      drawing = host
        .renderFrame()
        .then((report) => {
          if (disposed) return;
          lastFrame =
            report.cpuPrepareMs + report.cpuSubmitMs + report.queueWaitMs;
          rendererName = ["WebGPU", host.device()?.adapterInfo?.vendor]
            .filter(Boolean)
            .join(" · ");
          if (toggle.checked && georeferenced) {
            const { rasterLayers: layers, rasterPending } = member.drawSet();
            status.setAttribute(
              "aria-busy",
              String(!!rasterPending || report.uploadsPending),
            );
            const label = layers?.[1]?.length
              ? presets[region].provider
              : layers?.[0]?.length
                ? "Satellite overview"
                : "Loading basemap";
            if (status.value !== label) status.value = label;
          }
          const timestamp = performance.now();
          for (const listener of presentation) listener(timestamp);
          nextFrame ||= report.uploadsPending;
        }, onError)
        .finally(() => {
          drawing = undefined;
          if (nextFrame) {
            nextFrame = false;
            scheduleRender();
          }
        });
    });
  };
  const host = createSceneHost({
    container,
    memory,
    scheduleRender,
    translucency: "source-over",
  });
  const capacity = 128;
  const segments = 32;
  const layer = createSurfaceLayer({
    memory,
    renderer: host.renderer,
    submissions: host.submissions,
    device: host.device,
    capacity,
    segments,
    stitchLodEdges: true,
    capMode: "stretch",
    rasterLayers: rasterLayers.map(({ tileSize, maximumTiles }) => ({
      tileSize,
      capacity: maximumTiles,
    })),
  });
  const member = createSurfaceMember(host.memberContext(), {
    frame,
    maximumPatches: capacity,
    geometry: { segments, height: groundHeightAt },
    rendererBytes: layer.capacityBytes(),
    rasterLayers,
    maximumErrorCssPx: 1,
    refineForImagery: true,
    presentedPatches: () =>
      layer.presentedFrame()?.entries.map(({ patch }) => patch) ?? [],
  });
  const registration = host.addMember(
    member,
    layer,
    ({ drawn, rasterLayers, rasterTargets }) => {
      layer.setEntries(
        drawn.map((patch) => ({
          id: tileKey(patch.tile),
          patch,
          colorA: [0.14, 0.22, 0.27, 1],
          colorB: [0.14, 0.22, 0.27, 1],
          split: 1,
          checks: 0,
        })),
        rasterLayers,
        rasterTargets,
      );
    },
    { id: "basemap", qualityManaged: true },
  );
  const viewport = () =>
    [
      Math.max(1, container.clientWidth),
      Math.max(1, container.clientHeight),
    ] as const;
  const verticalFov = Math.PI / 4;
  const navigation = installGlobeNavigation({
    container,
    frame,
    layer,
    schedulePaint: scheduleRender,
    beginInteraction: host.beginInteraction,
    endInteraction: host.endInteraction,
    terrainClearance: true,
    camera: lookAt(
      [0, -preset.distance * 0.25, preset.distance],
      [0, 0, 0],
      [0, 1, 0],
      {
        viewportCssPx: viewport(),
        verticalFov,
        devicePixelRatio: window.devicePixelRatio,
      },
    ),
  });
  const toggle = document.querySelector<HTMLInputElement>("#show-basemap")!;
  const status = document.querySelector<HTMLOutputElement>("#basemap-status")!;
  const controls = document.querySelector<HTMLElement>("#basemap-controls")!;
  controls.hidden = false;
  const credit = document.createElement("aside");
  credit.className = "basemap-credit";
  credit.setAttribute("aria-label", "Imagery attribution");
  credit.innerHTML = `<a href="https://cloudless.eox.at">EOxCloudless</a> by <a href="https://maps.eox.at/">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2016) · <a data-role="regional-credit"></a>`;
  const regionalCredit = credit.querySelector<HTMLAnchorElement>(
    "[data-role=regional-credit]",
  )!;
  const updateCredit = () => {
    const { credit: href, provider } = presets[region];
    regionalCredit.href = href;
    regionalCredit.textContent = provider;
  };
  updateCredit();
  container.append(credit);
  const syncBasemap = () => {
    registration.setActive(toggle.checked && georeferenced);
    toggle.disabled = !georeferenced;
    credit.hidden = !toggle.checked || !georeferenced;
    status.value = !georeferenced
      ? "Local coordinates"
      : toggle.checked
        ? "Loading basemap"
        : "Basemap off";
    status.setAttribute("aria-busy", String(toggle.checked && georeferenced));
    scheduleRender();
  };
  toggle.addEventListener("change", syncBasemap);
  document.querySelector("#globe-overview")!.addEventListener("click", () => {
    if (!georeferenced) {
      georeferenced = true;
      onCoordinateMode(true);
      syncBasemap();
      navigation.fit({ center: [0, 0, 0], radius: 6_000_000 });
    } else {
      const camera = navigation.camera();
      const [width, height] = camera.viewportCssPx;
      const hit = layer.pick(width / 2, height / 2);
      const location = sceneToGeodetic(frame, hit?.scenePoint ?? camera.eye);
      const center = geodeticToScene(frame, { ...location, height: 0 });
      navigation.flyTo({ center, radius: 6_000_000 });
    }
  });
  const resize = new ResizeObserver(() => {
    navigation.resizePerspective(viewport(), window.devicePixelRatio);
    scheduleRender();
  });
  resize.observe(container);
  scheduleRender();

  const lookAtExtent = (
    center: Vec3,
    distance: number,
    next: MapRegion | null,
  ) => {
    const needsSync = (next !== null) !== georeferenced;
    georeferenced = next !== null;
    if (next && next !== region) {
      region = next;
      member.setRasterSource(1, presets[region].source);
      // Regional presets can jump to a disjoint footprint. Start the draw
      // cut there while the member keeps its decoded global imagery.
      layer.releaseGraphicsResources();
      updateCredit();
    }
    if (needsSync) {
      onCoordinateMode(georeferenced);
      syncBasemap();
    }
    navigation.fit(
      { center, radius: distance * Math.sin(verticalFov / 2) },
      georeferenced,
    );
  };
  let lastFrameFit: { center: Vec3; distance: number } | null = null;
  const frameVisible = (
    next: MapRegion | null = georeferenced ? region : null,
  ) => {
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
    lastFrameFit = { center, distance: radius * 2.8 };
    lookAtExtent(center, lastFrameFit.distance, next);
    return true;
  };
  return {
    host,
    ecefToScene,
    scheduleRender,
    onPresentation: (listener: (timestamp: number) => void) =>
      presentation.add(listener),
    lastFrameMs: () => lastFrame,
    diagnostics: () => ({
      residentBytes: layer.residentBytes(),
      drawnPatches: layer.presentedFrame()?.entries.length ?? 0,
    }),
    rendererName: () => rendererName,
    lookAt: lookAtExtent,
    frameVisible,
    lastFrameFit: () => lastFrameFit,
    dispose() {
      disposed = true;
      cancelAnimationFrame(scheduled);
      resize.disconnect();
      navigation.setEnabled(false);
      if (drawing) void drawing.finally(() => host.dispose());
      else host.dispose();
    },
  };
};

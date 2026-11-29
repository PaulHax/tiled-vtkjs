import {
  createSceneFrame,
  createSceneHost,
  createSurfaceLayer,
  createSurfaceMember,
  geodeticFromDegrees,
  lookAt,
  type RasterSource,
  type Vec3,
} from "../../../src/webgpu";
import type { MemoryPool } from "../../../src/core/memoryPool";
import { tileKey, type GeodeticRectangle } from "../../../src/core/webMercator";
import { createEcefToEnuTransform } from "../../../src/tiles3d/rtc";
import { installGlobeNavigation } from "../webgpu/navigation";
import { AMSTERDAM } from "./places";

export type MapScene = "amsterdam" | "jastrzebia-gora";

const globalImagery: RasterSource = {
  template:
    "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg",
  tileSize: 256,
  maxZoom: 14,
  maximumTiles: 48,
  levelRule: "nearest",
};

const regionalImagery = (
  endpoint: string,
  layer: string,
  [west, south, east, north]: readonly number[],
): RasterSource => {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const coverage: GeodeticRectangle = {
    west: radians(west!),
    south: radians(south!),
    east: radians(east!),
    north: radians(north!),
  };
  return {
    template: `${endpoint}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layer}&STYLES=&CRS=EPSG:3857&FORMAT=image/png&TRANSPARENT=TRUE&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}`,
    tileSize: 256,
    minZoom: 11,
    maxZoom: 19,
    maximumTiles: 64,
    levelRule: "nearest",
    coverage,
  };
};

const presets = {
  amsterdam: {
    origin: [
      AMSTERDAM.longitude,
      AMSTERDAM.latitude,
      AMSTERDAM.napZeroHeight,
    ] as const,
    groundHeight: AMSTERDAM.napZeroHeight - 3,
    distance: AMSTERDAM.viewDistance,
    source: regionalImagery(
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
    groundHeight: 0,
    distance: 6000,
    source: {
      ...regionalImagery(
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

export const createExplorerBasemap = (
  scene: MapScene,
  container: HTMLElement,
  memory: MemoryPool,
  onError: (error: unknown) => void,
) => {
  const preset = presets[scene];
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
          if (toggle.checked) {
            const { rasterLayers: layers, rasterPending } = member.drawSet();
            status.setAttribute(
              "aria-busy",
              String(!!rasterPending || report.uploadsPending),
            );
            const label = layers?.[1]?.length
              ? preset.provider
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
    translucency: scene === "jastrzebia-gora" ? "source-over" : undefined,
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
    geometry: { segments, height: () => preset.groundHeight },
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
  credit.innerHTML = `<a href="https://cloudless.eox.at">EOxCloudless</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2016) · <a href="${preset.credit}">${preset.provider}</a>`;
  container.append(credit);
  toggle.addEventListener("change", () => {
    registration.setActive(toggle.checked);
    credit.hidden = !toggle.checked;
    status.value = toggle.checked ? "Loading basemap" : "Basemap off";
    status.setAttribute("aria-busy", String(toggle.checked));
    scheduleRender();
  });
  document.querySelector("#globe-overview")!.addEventListener("click", () => {
    navigation.flyTo({ center: [0, 0, 0], radius: 6_000_000 });
  });
  const resize = new ResizeObserver(() => {
    navigation.resizePerspective(viewport(), window.devicePixelRatio);
    scheduleRender();
  });
  resize.observe(container);
  scheduleRender();

  const lookAtExtent = (center: Vec3, distance: number) => {
    navigation.fit({ center, radius: distance * Math.sin(verticalFov / 2) });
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
    lookAtExtent(center, radius * 2.8);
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

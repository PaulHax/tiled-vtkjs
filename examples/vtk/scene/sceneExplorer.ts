import { createDatasetOperations } from "./datasetOperations";
import { createFreemanSource, FREEMAN_URL } from "./freeman";
import type { Bounds } from "../../../src";
import type { StreamedWorkRegistration } from "../../../src/core/streamedSceneCoordinator";
import {
  createCopcWorkerTileSource,
  type PointPresentation,
  type TileSource,
} from "../../../src/points";
import {
  geodeticFromDegrees,
  geodeticToEcef,
} from "../../../src/core/ellipsoid";
import { copcPointCloud, tileset3d } from "tiled-vtkjs/scene";
import { createGaussianSource, GAUSSIAN_CITY } from "./gaussian";
import type { GaussianDataset } from "./gaussianDatasets";
import type { TilesetOptions } from "tiled-vtkjs/scene";
import {
  IDENTITY,
  invert,
  multiply,
  transformPoint,
} from "../../../src/core/mat4";
import { createBag3dTilesetFetch } from "./bag3d";
import { decodeAssets } from "tiled-vtkjs/assets";
import {
  renderDiagnostics,
  type MemberRow,
  type MemberStats,
} from "./diagnostics";
import { renderExplorerShell, type ExplorerPreset } from "./explorerShell";
import { createSplatGovernor, TARGET_FRAME_MS } from "./splatGovernor";
import { createFrameRateMonitor } from "./frameRate";
import { harnessRequested } from "../harness/requested";
import type { HarnessDatasetControls } from "../harness/sceneHandle";
import { createExplorerBasemap, type MapRegion } from "./explorerBasemap";
import { createLocalTilesSource } from "./localTiles";
import {
  AMSTERDAM,
  BAG3D_ENDPOINT,
  PLACES,
  ecefToEnu,
  ecefToEnuAt,
  rdToScene,
  type Place,
} from "./places";
import { HOSTED_POINT_CLOUDS } from "./sceneCatalog";
import { hostedPointPlacement, projectedPointsToScene } from "./pointPlaces";

const element = <T extends Element>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`The explorer is missing ${selector}`);
  return found;
};

type Dataset = {
  readonly id: string;
  readonly kind: "points" | "tiles";
  readonly label: string;
  readonly card: HTMLDetailsElement;
  readonly statsElement: HTMLElement;
  readonly registration: StreamedWorkRegistration;
  readonly source?: TileSource;
  readonly region?: MapRegion;
  /** Ellipsoidal origin height for the current terrain mode. */
  readonly anchorHeight?: number;
  visible: boolean;
  readonly location: DatasetLocation | null;
  readonly controls: HarnessDatasetControls;
  readonly view: ViewTarget | null;
  readonly sceneBounds?: () => Bounds | undefined;
  stats(): MemberStats;
  release(): void;
};

/**
 * A dataset's settings, as something other than a pointer can reach them.
 *
 * Each setter writes the card's own control and dispatches the event a hand
 * would have produced, so a swept setting and a clicked one take exactly the
 * same path. A benchmark that reconfigured the member directly would be
 * measuring a configuration the page cannot actually produce.
 */
const fire = (target: HTMLElement, type: "input" | "change"): void => {
  target.dispatchEvent(new Event(type, { bubbles: true }));
};

type ViewTarget = {
  readonly center: readonly [number, number, number];
  readonly distance: number;
  readonly bounds?: readonly number[];
};

type DatasetLocation = {
  readonly kind: "points-url" | "points-place" | "tiles-url" | "tiles-place";
  readonly value: string;
};

type PointSource = {
  readonly source: string | Blob;
  readonly label: string;
  readonly place?: Place;
  readonly location: DatasetLocation | null;
};

type TilesSource = {
  readonly label: string;
  readonly endpoint: string;
  readonly tilesetToScene?: TilesetOptions["tilesetToScene"];
  readonly mapRegion?: MapRegion;
  readonly mapOrigin?: readonly [number, number, number];
  /** Local elevation that should sit on the terrain. */
  readonly floorHeight?: number;
  readonly mapNote?: string;
  readonly view?: ViewTarget;
  readonly place?: Place;
  readonly prepare?: (signal: AbortSignal) => Promise<TilesSource>;
  readonly attribution?: GaussianDataset;
  readonly replacesTerrain?: boolean;
  readonly fetchTileset?: TilesetOptions["fetchTileset"];
  readonly fetchContent?: TilesetOptions["fetchContent"];
  readonly location: DatasetLocation | null;
};

const pointPresets: readonly PointSource[] = [
  ...HOSTED_POINT_CLOUDS.map(({ label, url }) => ({
    label,
    source: url,
    location: { kind: "points-url" as const, value: url },
  })),
  ...PLACES.map((place) => ({
    label: place.label,
    source: place.copcUrl,
    place,
    location: { kind: "points-place" as const, value: place.label },
  })),
];

const tilesPreset = (place: Place, radiusMeters = 3_000): TilesSource => ({
  label: `3DBAG buildings · ${place.label}`,
  endpoint: `${BAG3D_ENDPOINT}/tileset.json`,
  place,
  fetchTileset: createBag3dTilesetFetch({
    endpoint: BAG3D_ENDPOINT,
    center: geodeticToEcef(
      geodeticFromDegrees(place.longitude, place.latitude, place.napZeroHeight),
    ),
    radiusMeters,
  }),
  location: { kind: "tiles-place", value: place.label },
});

const tilePresets: readonly TilesSource[] = [
  ...PLACES.map((place) => tilesPreset(place)),
  createFreemanSource(),
  createGaussianSource(),
];

const basename = (value: string): string => {
  try {
    const path = new URL(value).pathname;
    return decodeURIComponent(path.slice(path.lastIndexOf("/") + 1)) || value;
  } catch {
    return value;
  }
};

const tilesEndpoint = (value: string): string => {
  const url = new URL(value);
  if (url.pathname.endsWith("/")) url.pathname += "tileset.json";
  return url.href;
};

const boundsView = (bounds: Bounds | undefined): ViewTarget | null => {
  if (!bounds) return null;
  const center: [number, number, number] = [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
  const radius =
    Math.hypot(
      bounds.max[0] - bounds.min[0],
      bounds.max[1] - bounds.min[1],
      bounds.max[2] - bounds.min[2],
    ) / 2;
  return Number.isFinite(radius) && radius > 0
    ? {
        center,
        distance: radius * 2.8,
        bounds: [
          bounds.min[0],
          bounds.max[0],
          bounds.min[1],
          bounds.max[1],
          bounds.min[2],
          bounds.max[2],
        ],
      }
    : null;
};

const makeCard = (
  id: string,
  label: string,
  subtitle: string,
): {
  card: HTMLDetailsElement;
  body: HTMLElement;
  stats: HTMLElement;
  title: HTMLElement;
} => {
  const card = document.createElement("details");
  card.className = "dataset-card";
  card.innerHTML = `
    <summary>
      <span class="dataset-heading">
        <strong></strong>
        <small data-role="subtitle"></small>
      </span>
    </summary>
    <div class="dataset-body" data-role="body"></div>
  `;
  const title = card.querySelector<HTMLElement>("strong")!;
  title.textContent = label;
  card.querySelector<HTMLElement>('[data-role="subtitle"]')!.textContent =
    subtitle;
  const body = card.querySelector<HTMLElement>('[data-role="body"]')!;
  const stats = document.createElement("div");
  stats.id = `${id}-stats`;
  stats.className = "dataset-stats";
  return { card, body, stats, title };
};

type Activity = {
  readonly state: "loading" | "processing" | "rendering" | "settled" | "error";
  readonly label: string;
  readonly detail: string;
};

const setActivity = (element: HTMLElement, activity: Activity): void => {
  element.dataset.state = activity.state;
  element.querySelector<HTMLElement>(
    '[data-role="activity-label"]',
  )!.textContent = activity.label;
  element.title = activity.detail;
  element.setAttribute("aria-label", activity.detail);
};

const datasetActivity = (stats: MemberStats): Activity => {
  if (stats.kind === "tiles3d" && stats.errorCount > 0) {
    return {
      state: "error",
      label: "Some data is not loading",
      detail: stats.lastError ?? "The 3D Tiles source reported an error",
    };
  }
  if (stats.kind === "tiles3d" && stats.sourceState === "loading") {
    return {
      state: "loading",
      label: "Fetching data",
      detail: "Fetching the 3D Tiles tileset",
    };
  }
  const pending = stats.kind === "points" ? stats.loadPending : stats.pending;
  return pending
    ? {
        state: "processing",
        label: "Processing data",
        detail: pending + " streaming operations are pending",
      }
    : {
        state: "settled",
        label: "Up to date",
        detail: "The dataset is up to date for the current view",
      };
};

const infoTip = (description: string): string =>
  `<span class="info-tip" tabindex="0" title="${description}" aria-label="${description}" data-tooltip="${description}">i</span>`;

const locationKey = (location: DatasetLocation): string =>
  `${location.kind}:${location.value}`;

const parseLocation = (value: string): DatasetLocation | null => {
  const separator = value.indexOf(":");
  if (separator < 0) return null;
  const kind = value.slice(0, separator);
  if (
    kind !== "points-url" &&
    kind !== "points-place" &&
    kind !== "tiles-url" &&
    kind !== "tiles-place"
  ) {
    return null;
  }
  return { kind, value: value.slice(separator + 1) };
};

const sourceForLocation = (
  location: DatasetLocation,
): PointSource | TilesSource | null => {
  if (location.kind === "points-url") {
    return {
      source: location.value,
      label: basename(location.value),
      location,
    };
  }
  if (location.kind === "tiles-url") {
    if (location.value === FREEMAN_URL) return createFreemanSource();
    if (location.value === GAUSSIAN_CITY.url) return createGaussianSource();
    return {
      endpoint: tilesEndpoint(location.value),
      label: basename(location.value) || "3D Tiles",
      location,
    };
  }
  const place = PLACES.find((candidate) => candidate.label === location.value);
  if (!place) return null;
  return location.kind === "points-place"
    ? {
        source: place.copcUrl,
        label: place.label,
        place,
        location,
      }
    : tilesPreset(place);
};

const datasetMapLocation = (input: PointSource | TilesSource) => {
  if (input.place) {
    const { longitude, latitude, napZeroHeight } = input.place;
    return {
      region: "amsterdam",
      origin: [longitude, latitude, napZeroHeight],
    } as const;
  }
  if ("source" in input) return hostedPointPlacement(input.source) ?? null;
  return input.mapRegion
    ? { region: input.mapRegion, origin: input.mapOrigin }
    : null;
};

const presetSources = (
  preset: ExplorerPreset,
  parameters: URLSearchParams,
  mapScene: MapRegion | null,
): readonly (PointSource | TilesSource)[] => {
  const url = parameters.get("url");
  const tiles = parameters.get("tiles");
  const pointPlace = parameters.get("pointPlace");
  if (
    mapScene === "amsterdam" &&
    !parameters.has("tiles") &&
    !parameters.has("pointPlace") &&
    !parameters.has("url")
  )
    return [
      tilesPreset(AMSTERDAM),
      pointPresets.find(({ place }) => place === AMSTERDAM)!,
    ];
  if (mapScene === "jastrzebia-gora" && !parameters.has("tiles"))
    return [createGaussianSource()];
  if (preset === "points" && !parameters.has("tiles")) {
    const source = url
      ? sourceForLocation({ kind: "points-url", value: url })
      : pointPlace
        ? sourceForLocation({ kind: "points-place", value: pointPlace })
        : null;
    return [source ?? pointPresets[0]!];
  }
  const place =
    PLACES.find((candidate) =>
      candidate.label.startsWith(parameters.get("place") ?? ""),
    ) ?? PLACES[0]!;
  if (preset === "tiles" || parameters.has("tiles"))
    return [
      tiles
        ? sourceForLocation({ kind: "tiles-url", value: tiles })!
        : tilesPreset(place),
    ];
  return [
    tilesPreset(place),
    pointPresets.find((candidate) => candidate.place === place)!,
  ];
};

const pointPresentation = (
  mode: "auto" | "fixed",
  value: number,
): PointPresentation =>
  mode === "auto" ? { mode, userScale: value } : { mode, diameterCssPx: value };

export const startSceneExplorer = (preset: ExplorerPreset): void => {
  const startup = new MessageChannel();
  startup.port1.onmessage = () => {
    startup.port1.close();
    startup.port2.close();
    void openSceneExplorer(preset).catch((error: unknown) => {
      const message = element<HTMLOutputElement>("#message");
      message.hidden = false;
      message.textContent =
        error instanceof Error ? error.message : String(error);
    });
  };
  startup.port2.postMessage(null);
};

const WEBGPU_REQUIRED =
  "This viewer needs a WebGPU adapter. None is available.";

const openSceneExplorer = async (preset: ExplorerPreset) => {
  renderExplorerShell(preset);
  if (!navigator.gpu) throw new Error(WEBGPU_REQUIRED);
  const parameters = new URLSearchParams(window.location.search);
  const benchmarkParams = harnessRequested() ? parameters : null;
  const benchmarkMemoryMiB = benchmarkParams?.get("benchmarkMemoryMiB") ?? null;
  const resourceBudgetBytes =
    benchmarkMemoryMiB === null
      ? 512 * 1024 ** 2
      : Number(benchmarkMemoryMiB) * 1024 * 1024;
  if (!Number.isSafeInteger(resourceBudgetBytes) || resourceBudgetBytes <= 0)
    throw new RangeError("The benchmark memory budget must be positive");
  const cameraParam = benchmarkParams?.get("benchmarkCamera");
  const sseParam = benchmarkParams?.get("benchmarkSse");
  const benchmarkSse = sseParam == null ? undefined : Number(sseParam);
  if (
    benchmarkSse !== undefined &&
    (!Number.isFinite(benchmarkSse) || benchmarkSse <= 0)
  )
    throw new RangeError("The benchmark screen-space error must be positive");
  const viewer = element<HTMLElement>("#viewer");
  const requestedMap = parameters.get("basemap");
  const placeParam = parameters.get("place");
  const mapScene: MapRegion | null = benchmarkParams
    ? null
    : requestedMap === "amsterdam" || requestedMap === "jastrzebia-gora"
      ? requestedMap
      : preset === "combined" &&
          placeParam &&
          AMSTERDAM.label.startsWith(placeParam)
        ? "amsterdam"
        : null;
  const reportSceneError = (error: unknown) => {
    sceneError = error instanceof Error ? error.message : String(error);
  };
  const linkedSources = parameters
    .getAll("data")
    .map(parseLocation)
    .filter((location): location is DatasetLocation => location !== null)
    .map(sourceForLocation)
    .filter((source): source is PointSource | TilesSource => source !== null);
  const initialSources = linkedSources.length
    ? linkedSources
    : presetSources(preset, parameters, mapScene);
  const initialLocation = datasetMapLocation(initialSources[0]!);
  let mappedMode = initialLocation !== null;
  const applyVisibility = (dataset: Dataset) => {
    dataset.registration.setActive(
      dataset.visible && (!map || mappedMode === !!dataset.region),
    );
  };
  const setCoordinateMode = (mapped: boolean) => {
    mappedMode = mapped;
    for (const dataset of datasets) applyVisibility(dataset);
  };
  const viewHost = await createExplorerBasemap(
    benchmarkParams ? null : initialLocation,
    viewer,
    benchmarkParams?.has("benchmarkBudget") ? resourceBudgetBytes : undefined,
    reportSceneError,
    setCoordinateMode,
    !benchmarkParams,
  );
  const map = benchmarkParams ? null : viewHost;
  const { host } = viewHost;
  const assets = decodeAssets({
    base: window.location.origin + "/",
    tilesetWorker: "tiles3d-decode-worker.js",
  });
  if (cameraParam != null) {
    const pose = JSON.parse(cameraParam) as {
      position?: unknown;
      target?: unknown;
      up?: unknown;
    } | null;
    const vector = (value: unknown): value is [number, number, number] =>
      Array.isArray(value) &&
      value.length === 3 &&
      value.every(Number.isFinite);
    if (!vector(pose?.position) || !vector(pose.target) || !vector(pose.up))
      throw new RangeError(
        "The benchmark camera requires finite position, target and up vectors",
      );
    viewHost.setCamera(pose.position, pose.target, pose.up);
  }
  const referenceLimit = benchmarkParams?.get("referenceSplatLimit");
  if (referenceLimit != null)
    void viewHost.ready().then(
      () => {
        const active = host.budgets();
        if (active)
          host.setBudgets({
            ...active,
            budgets: { ...active.budgets, splats: Number(referenceLimit) },
          });
      },
      () => {},
    );
  const frameRate = createFrameRateMonitor(
    viewHost,
    element<HTMLElement>("#frame-rate"),
  );
  const sceneActivity = element<HTMLElement>("#scene-activity");
  const datasetList = element<HTMLElement>("#dataset-list");
  const message = element<HTMLOutputElement>("#message");
  const stats = element<HTMLElement>("#stats");
  const resetView = element<HTMLButtonElement>("#reset-view");

  const dialog = element<HTMLDialogElement>("#add-dataset-dialog");
  const addForm = element<HTMLFormElement>("#add-dataset-form");
  const datasetType = element<HTMLSelectElement>("#dataset-type");
  const sourceType = element<HTMLSelectElement>("#source-type");
  const presetSelect = element<HTMLSelectElement>("#dataset-preset");
  const urlInput = element<HTMLInputElement>("#dataset-url");
  const filesInput = element<HTMLInputElement>("#dataset-files");
  const nameInput = element<HTMLInputElement>("#dataset-name");
  const addError = element<HTMLOutputElement>("#add-dataset-error");
  const localHint = element<HTMLElement>("#local-source-hint");
  const dialogHeading = element<HTMLElement>("#add-dataset-heading");
  const dialogDescription = element<HTMLElement>("#add-dataset-description");
  const submitDataset = element<HTMLButtonElement>("#submit-dataset");
  const datasets: Dataset[] = [];
  const operations = createDatasetOperations();
  let disposed = false;
  let nextDatasetId = 1;
  let loading = 0;
  let sceneError: string | null = null;
  let pendingFit: Dataset | null = null;
  let replacing: Dataset | null = null;
  let governor: ReturnType<typeof createSplatGovernor> | undefined;
  viewHost.onPresentation((_, interval) =>
    governor?.frame(viewHost.camera(), interval),
  );
  // Wait for camera fitting and full detail before reporting idle.
  viewHost.holdSettledWhile(
    () => pendingFit !== null || loading > 0 || !!governor?.reduced(),
  );

  const syncUrl = (): void => {
    const url = new URL(window.location.href);
    if (mapScene) url.searchParams.set("basemap", mapScene);
    for (const name of ["url", "place", "pointPlace", "tiles", "data"]) {
      url.searchParams.delete(name);
    }
    const locations = datasets.flatMap((dataset) =>
      dataset.location ? [dataset.location] : [],
    );
    if (locations.length === datasets.length && locations.length === 1) {
      const location = locations[0]!;
      if (location.kind === "points-url")
        url.searchParams.set("url", location.value);
      else if (location.kind === "points-place")
        url.searchParams.set("pointPlace", location.value);
      else if (location.kind === "tiles-url")
        url.searchParams.set("tiles", location.value);
      else url.searchParams.set("place", location.value);
    } else {
      for (const location of locations) {
        url.searchParams.append("data", locationKey(location));
      }
    }
    window.history.replaceState(null, "", url);
  };

  const frameDataset = (dataset: Dataset) => {
    pendingFit = null;
    const region = dataset.region ?? null;
    const view = dataset.view ?? boundsView(dataset.sceneBounds?.());
    if (view) {
      viewHost.lookAt(view.center, view.distance, map ? region : null);
    } else if (dataset.sceneBounds) {
      if (dataset.visible) {
        pendingFit = dataset;
        map?.setRegion(region);
      }
    } else {
      viewHost.frameVisible();
    }
  };

  const removeDataset = (dataset: Dataset, frameRemaining = true): void => {
    operations.cancel(dataset.card);
    const index = datasets.indexOf(dataset);
    if (index >= 0) datasets.splice(index, 1);
    if (pendingFit === dataset) pendingFit = null;
    dataset.release();
    dataset.card.remove();
    syncUrl();
    if (frameRemaining && datasets.length === 1) frameDataset(datasets[0]!);
    viewHost.scheduleRender();
  };

  const addPointDataset = async (
    input: PointSource,
    displayName = input.label,
    frame = datasets.length === 0,
    before: Element | null = null,
  ): Promise<Dataset> => {
    const operation = operations.begin(before);
    loading += 1;
    try {
      operation.check();
      const source = await createCopcWorkerTileSource({
        signal: operation.signal,
        source: input.source,
        createWorker: () =>
          new Worker(new URL("../copc.worker.ts", import.meta.url), {
            type: "module",
          }),
        lazPerfWasmUrl: assets.lazPerfWasm,
      });
      try {
        operation.check();
      } catch (error) {
        source.dispose?.();
        throw error;
      }
      const id = `dataset-${nextDatasetId++}`;
      const built = makeCard(id, displayName, "Point cloud · COPC");
      built.card.open =
        before instanceof HTMLDetailsElement
          ? before.open
          : preset !== "combined" && datasets.length === 0;
      built.body.innerHTML = `
        <div class="toggle-row">
          <label><input data-role="visible" type="checkbox" checked /> Visible</label>
          <button data-role="frame" class="text-button" type="button">Zoom to fit</button>
          <button data-role="remove" class="text-button danger" type="button">Remove</button>
        </div>
        <div class="field-grid">
          <div>
            <label>Point size ${infoTip("Auto derives a screen-space point diameter from projected density. Fixed uses one CSS-pixel diameter at every zoom level.")}</label>
            <select data-role="size-mode"><option value="auto">Auto</option><option value="fixed">Fixed</option></select>
          </div>
        </div>
        <div>
          <label data-role="size-label">Point size scale ${infoTip("Multiplier for the automatically calculated point diameter. 1× uses the computed size; lower values make finer points and reveal more gaps.")}</label>
          <div class="range-output">
            <input data-role="size" type="range" min="0.25" max="2" step="0.05" value="0.5" />
            <output data-role="size-value">0.50×</output>
          </div>
        </div>
        <div>
          <label>Point budget ${infoTip("Maximum number of points selected for this dataset.")}</label>
          <input data-role="fixed-budget" type="number" min="1000" step="100000" value="2000000" />
        </div>
      `;
      built.body.append(built.stats);
      datasetList.insertBefore(built.card, before);

      const query = <T extends Element>(role: string): T =>
        built.body.querySelector<T>(`[data-role="${role}"]`)!;
      const visible = query<HTMLInputElement>("visible");

      const sizeMode = query<HTMLSelectElement>("size-mode");
      const size = query<HTMLInputElement>("size");
      const sizeLabel = query<HTMLElement>("size-label");
      const sizeValue = query<HTMLOutputElement>("size-value");

      const fixedBudget = query<HTMLInputElement>("fixed-budget");

      let autoSize = 0.5;
      let fixedSize = 2;
      const placement = map ? hostedPointPlacement(input.source) : undefined;
      const region = datasetMapLocation(input)?.region;
      const localToScene =
        input.place && map
          ? multiply(map.ecefToScene, invert(ecefToEnu(input.place))!)
          : IDENTITY;
      const transform =
        (placement && projectedPointsToScene(placement, map!.ecefToScene)) ||
        (input.place
          ? multiply(localToScene, rdToScene(input.place))
          : undefined);
      const mounted = viewHost.add(
        copcPointCloud({
          source,
          placement: transform,
          presentation: pointPresentation("auto", 0.5),
          errorTarget: benchmarkSse,
        }),
        id,
      );
      const registration = {
        setActive: mounted.setVisible,
        release: mounted.release,
      };
      registration.setActive(!map || mappedMode === !!region);
      const member = await mounted.ready;
      const view = boundsView(source.metadata().bounds);
      const mappedView =
        placement && view && transform
          ? {
              center: transformPoint(transform, view.center),
              distance: view.distance * placement.scale,
            }
          : view;
      const dataset: Dataset = {
        id,
        kind: "points",
        label: displayName,
        card: built.card,
        statsElement: built.stats,
        registration,
        source,
        region,
        visible: true,
        location: input.location,
        view: input.place
          ? {
              center: transformPoint(localToScene, [0, 0, 30]),
              distance: input.place.viewDistance,
            }
          : mappedView,
        controls: {
          setVisible: (next) => {
            visible.checked = next;
            fire(visible, "change");
          },
          setFixedPointBudget: (points) => {
            fixedBudget.value = String(Math.max(1_000, Math.floor(points)));
            fire(fixedBudget, "change");
          },
          setPointSize: (mode, value) => {
            sizeMode.value = mode;
            fire(sizeMode, "change");
            size.value = String(value);
            fire(size, "input");
          },
        },
        stats: member.stats,
        release: registration.release,
      };
      datasets.push(dataset);
      installPresetSwitcher(dataset, built.title);
      syncUrl();

      const updateConfig = (): void => {
        const pointMode = sizeMode.value as "auto" | "fixed";
        const pointValue = Number(size.value);
        member.setPresentation(pointPresentation(pointMode, pointValue));
        member.setPointBudget(Math.max(1_000, Number(fixedBudget.value)));
      };
      const syncSize = (): void => {
        const auto = sizeMode.value === "auto";
        size.min = "0.25";
        size.max = auto ? "2" : "8";
        size.step = auto ? "0.05" : "0.25";
        sizeLabel.childNodes[0]!.textContent = auto
          ? "Point size scale "
          : "Point size (CSS px) ";
        sizeValue.textContent = auto
          ? `${Number(size.value).toFixed(2)}×`
          : `${Number(size.value).toFixed(2)} px`;
        updateConfig();
      };
      visible.addEventListener("change", () => {
        dataset.visible = visible.checked;
        applyVisibility(dataset);
      });
      query<HTMLButtonElement>("frame").addEventListener("click", () =>
        frameDataset(dataset),
      );
      sizeMode.addEventListener("change", () => {
        size.value = String(sizeMode.value === "auto" ? autoSize : fixedSize);
        syncSize();
      });
      size.addEventListener("input", () => {
        if (sizeMode.value === "auto") autoSize = Number(size.value);
        else fixedSize = Number(size.value);
        syncSize();
      });
      fixedBudget.addEventListener("change", updateConfig);

      query<HTMLButtonElement>("remove").addEventListener("click", () =>
        removeDataset(dataset),
      );

      if (frame) frameDataset(dataset);
      return dataset;
    } finally {
      operation.finish();
      loading -= 1;
    }
  };

  const addTilesDataset = async (
    input: TilesSource,
    displayName = input.label,
    frame = datasets.length === 0,
    before: Element | null = null,
  ): Promise<Dataset> => {
    const operation = operations.begin(before);
    loading += 1;
    try {
      operation.check();
      input = input.prepare ? await input.prepare(operation.signal) : input;
      operation.check();
      const id = `dataset-${nextDatasetId++}`;
      const built = makeCard(id, displayName, "3D Tiles 1.1");
      built.card.open =
        before instanceof HTMLDetailsElement
          ? before.open
          : preset !== "combined" && datasets.length === 0;
      built.body.innerHTML = `
      <div class="toggle-row">
        <label><input data-role="visible" type="checkbox" checked /> Visible</label>
        <button data-role="frame" class="text-button" type="button">Zoom to fit</button>
        <button data-role="remove" class="text-button danger" type="button">Remove</button>
      </div>
      <div>
        <label>Maximum screen-space error ${infoTip("Largest projected tile error the renderer accepts. Lower values load finer tiles and cost more CPU, network, and GPU work.")}</label>
        <div class="range-output">
          <input data-role="sse" type="range" min="4" max="64" step="2" value="16" />
          <output data-role="sse-value">16 px</output>
        </div>
      </div>
    `;
      if (input.mapNote && map) {
        const note = document.createElement("p");
        note.className = "field-note";
        note.textContent = input.mapNote;
        built.body.append(note);
      }
      if (input.attribution) {
        const attribution = document.createElement("p");
        attribution.className = "field-note";
        attribution.dataset.role = "attribution";
        attribution.append(`${input.attribution.attribution}. `);
        for (const [text, url] of [
          ["Source scene", input.attribution.source],
          ["CC BY 4.0", input.attribution.license],
        ]) {
          const link = document.createElement("a");
          link.textContent = text!;
          link.href = url!;
          link.target = "_blank";
          link.rel = "noopener";
          attribution.append(link, " ");
        }
        built.body.append(attribution);
      }
      built.body.append(built.stats);
      datasetList.insertBefore(built.card, before);
      const query = <T extends Element>(role: string): T =>
        built.body.querySelector<T>(`[data-role="${role}"]`)!;
      const visible = query<HTMLInputElement>("visible");
      const sse = query<HTMLInputElement>("sse");
      const sseValue = query<HTMLOutputElement>("sse-value");
      if (benchmarkSse !== undefined) {
        sse.min = String(Math.min(Number(sse.min), benchmarkSse));
        sse.max = String(Math.max(Number(sse.max), benchmarkSse));
        sse.step = "any";
        sse.value = String(benchmarkSse);
        sseValue.textContent = String(benchmarkSse) + " px";
      }
      const localPlacement =
        input.tilesetToScene ??
        (input.place ? ecefToEnu(input.place) : IDENTITY);
      const region = datasetMapLocation(input)?.region;
      let { mapOrigin } = input;
      let anchorHeight: number | undefined;
      if (map && mapOrigin && input.floorHeight !== undefined) {
        const [longitude, latitude] = mapOrigin;
        const ground = await map.groundHeightAt(
          longitude,
          latitude,
          operation.signal,
        );
        anchorHeight = ground - input.floorHeight;
        mapOrigin = [longitude, latitude, anchorHeight];
      }
      operation.check();
      const localToScene =
        map && region
          ? multiply(
              map.ecefToScene,
              invert(mapOrigin ? ecefToEnuAt(...mapOrigin) : localPlacement)!,
            )
          : IDENTITY;
      const mounted = viewHost.add(
        tileset3d({
          url: input.endpoint,
          revision: `${id}:${Date.now()}`,
          tilesetToScene:
            map && region
              ? mapOrigin
                ? multiply(localToScene, localPlacement)
                : map.ecefToScene
              : localPlacement,
          maximumScreenSpaceErrorPx: Number(sse.value),
          replacesTerrain: input.replacesTerrain,
          ...(input.fetchTileset ? { fetchTileset: input.fetchTileset } : {}),
          ...(input.fetchContent ? { fetchContent: input.fetchContent } : {}),
        }),
        id,
      );
      const registration = {
        setActive: mounted.setVisible,
        release: mounted.release,
      };
      registration.setActive(!map || mappedMode === !!region);
      const member = await mounted.ready;
      const sourceView =
        input.view ??
        (input.place
          ? {
              center: [0, 0, 30] as [number, number, number],
              distance: input.place.viewDistance,
            }
          : null);
      const view =
        sourceView && map && region
          ? {
              center: transformPoint(localToScene, sourceView.center),
              distance: sourceView.distance,
            }
          : sourceView;
      const dataset: Dataset = {
        id,
        kind: "tiles",
        label: displayName,
        card: built.card,
        statsElement: built.stats,
        registration,
        location: input.location,
        region,
        anchorHeight,
        visible: true,
        view,
        sceneBounds: member.sceneBounds,
        controls: {
          setVisible: (next) => {
            visible.checked = next;
            fire(visible, "change");
          },
          setScreenSpaceErrorPx: (px) => {
            sse.value = String(px);
            fire(sse, "input");
          },
        },
        stats: member.stats,
        release: () => registration.release(),
      };
      datasets.push(dataset);
      installPresetSwitcher(dataset, built.title);
      syncUrl();
      visible.addEventListener("change", () => {
        dataset.visible = visible.checked;
        applyVisibility(dataset);
      });
      query<HTMLButtonElement>("frame").addEventListener("click", () =>
        frameDataset(dataset),
      );
      sse.addEventListener("input", () => {
        sseValue.textContent = `${Number(sse.value)} px`;
        member.setScreenSpaceErrorPx(Number(sse.value));
      });
      query<HTMLButtonElement>("remove").addEventListener("click", () =>
        removeDataset(dataset),
      );
      if (frame) frameDataset(dataset);
      return dataset;
    } finally {
      operation.finish();
      loading -= 1;
    }
  };

  map?.onGroundChange(() => {
    // Track one scan so a terrain change moves the camera only once.
    let followCamera = true;
    for (const dataSet of datasets) {
      const { anchorHeight, location } = dataSet;
      if (anchorHeight === undefined || !location) continue;
      const source = sourceForLocation(location);
      if (!source) continue;
      const follow = followCamera;
      followCamera = false;
      replaceDataset(dataSet, source, dataSet.label, false).then(
        (substitute) => {
          if (follow && substitute.anchorHeight !== undefined)
            map.liftCamera(substitute.anchorHeight - anchorHeight);
        },
        (cause: unknown) => {
          if (cause instanceof DOMException && cause.name === "AbortError")
            return;
          reportSceneError(cause);
        },
      );
    }
  });

  const close = (): void => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("pagehide", onPageHide);
    operations.dispose();
    clearInterval(diagnosticsTimer);
    governor?.dispose();
    frameRate.dispose();
    for (const dataset of datasets) dataset.release();
    viewHost.dispose();
  };
  const onPageHide = (evt: PageTransitionEvent): void => {
    if (!evt.persisted) close();
  };
  window.addEventListener("pagehide", onPageHide);

  resetView.addEventListener("click", () => {
    pendingFit = null;
    if (datasets.length === 1 || (map && datasets.length))
      frameDataset(datasets[0]!);
    else viewHost.frameVisible();
  });

  const updateDiagnostics = (): void => {
    const rows: MemberRow[] = datasets.map((dataset) => ({
      id: dataset.id,
      label: dataset.label,
      stats: dataset.stats(),
    }));
    const splatsVisible = rows.some(
      ({ stats }, i) =>
        datasets[i]!.visible &&
        stats.kind === "tiles3d" &&
        stats.renderer.drawnSplats > 0,
    );
    if (splatsVisible !== !!governor) {
      governor?.dispose();
      governor = splatsVisible
        ? createSplatGovernor(host.setInteractionLimits)
        : undefined;
      frameRate.setTargetFrameMs(splatsVisible ? TARGET_FRAME_MS : null);
    }
    const coordinator = host.diagnostics();
    const activities = rows.map((row) => datasetActivity(row.stats));
    const overall: Activity =
      loading > 0
        ? {
            state: "loading",
            label: "Fetching data",
            detail: `Opening ${loading} new dataset${loading === 1 ? "" : "s"}`,
          }
        : datasets.length === 0
          ? {
              state: "settled",
              label: "No data",
              detail: "Add a dataset to begin streaming",
            }
          : activities.some((activity) => activity.state === "error")
            ? {
                state: "error",
                label: "Needs attention",
                detail: "One or more datasets reported an error",
              }
            : activities.some((activity) => activity.state === "loading")
              ? {
                  state: "loading",
                  label: "Fetching data",
                  detail:
                    "One or more datasets are fetching or waiting for data",
                }
              : activities.some((activity) => activity.state === "rendering")
                ? {
                    state: "rendering",
                    label: "Updating renderer",
                    detail:
                      "One or more datasets are submitting decoded content to the renderer",
                  }
                : activities.some(
                      (activity) => activity.state === "processing",
                    ) || coordinator.workPending
                  ? {
                      state: "processing",
                      label: "Processing data",
                      detail:
                        "One or more datasets are decoding or selecting detail",
                    }
                  : {
                      state: "settled",
                      label: "Up to date",
                      detail:
                        "All loaded datasets are up to date for the current view",
                    };
    setActivity(sceneActivity, overall);
    renderDiagnostics(
      stats,
      {
        coordinator,
        rows,
        basemap: map?.diagnostics(),
        frameMs: viewHost.lastFrameMs(),
        rendererName: viewHost.rendererName(),
        textureFormat: "rgba",
      },
      Object.fromEntries(
        datasets.map((dataset) => [dataset.id, dataset.statsElement]),
      ),
    );
    message.hidden =
      sceneError === null && (loading > 0 || datasets.length > 0);
    message.textContent =
      sceneError ?? "Add a point cloud or 3D Tiles dataset.";
    if (pendingFit) {
      frameDataset(pendingFit);
      if (!pendingFit) viewHost.scheduleRender();
    }
  };
  updateDiagnostics();
  const diagnosticsTimer = setInterval(updateDiagnostics, 250);
  void viewHost.ready().catch(() => {
    close();
    message.hidden = false;
    message.textContent = WEBGPU_REQUIRED;
  });

  const syncPresetChoices = (): void => {
    presetSelect.replaceChildren();
    const choices =
      datasetType.value === "points"
        ? pointPresets.map((item, index) => ({
            value: String(index),
            label: item.label,
          }))
        : tilePresets.map((source, index) => ({
            value: String(index),
            label: source.label,
          }));
    for (const choice of choices) {
      const option = document.createElement("option");
      option.value = choice.value;
      option.textContent = choice.label;
      presetSelect.append(option);
    }
    const tiles = datasetType.value === "tiles";
    urlInput.placeholder = tiles
      ? "https://example.com/tileset.json"
      : "https://example.com/cloud.copc.laz";
    filesInput.value = "";
    filesInput.accept = tiles ? ".json,.glb,.b3dm" : ".laz,.copc.laz";
    filesInput.multiple = tiles;
    if (tiles) filesInput.setAttribute("webkitdirectory", "");
    else filesInput.removeAttribute("webkitdirectory");
    localHint.textContent = tiles
      ? "Choose the tileset directory so tileset.json and every referenced payload remain available."
      : "Choose one COPC .laz file.";
  };
  const syncSourceFields = (): void => {
    element<HTMLElement>("#preset-source-fields").hidden =
      sourceType.value !== "preset";
    element<HTMLElement>("#url-source-fields").hidden =
      sourceType.value !== "url";
    element<HTMLElement>("#local-source-fields").hidden =
      sourceType.value !== "local";
  };
  datasetType.addEventListener("change", syncPresetChoices);
  sourceType.addEventListener("change", syncSourceFields);
  syncPresetChoices();
  syncSourceFields();

  function addDataset(
    source: PointSource | TilesSource,
    name = source.label,
    frame?: boolean,
    before?: Element,
  ): Promise<Dataset> {
    return "source" in source
      ? addPointDataset(source, name, frame, before)
      : addTilesDataset(source, name, frame, before);
  }

  async function replaceDataset(
    current: Dataset,
    source: PointSource | TilesSource,
    displayName = source.label,
    frameState = true,
  ): Promise<Dataset> {
    const replacement = await addDataset(
      source,
      displayName,
      frameState,
      current.card,
    );
    const currentIndex = datasets.indexOf(current);
    const appendedIndex = datasets.indexOf(replacement);
    if (currentIndex >= 0 && appendedIndex >= 0) {
      datasets.splice(appendedIndex, 1);
      datasets.splice(currentIndex, 0, replacement);
    }
    removeDataset(current, false);
    return replacement;
  }

  function openDatasetDialog(target: Dataset | null = null): void {
    replacing = target;
    addError.textContent = "";
    dialogHeading.textContent = target ? "Change dataset" : "Add dataset";
    dialogDescription.textContent = target
      ? `Replace ${target.label} while keeping the rest of the scene unchanged.`
      : "Add another independently controlled member to this view.";
    submitDataset.textContent = target ? "Change dataset" : "Add dataset";
    datasetType.disabled = false;
    if (target) datasetType.value = target.kind;
    sourceType.value = "preset";
    nameInput.value = "";
    urlInput.value = "";
    syncPresetChoices();
    syncSourceFields();
    dialog.showModal();
  }

  function installPresetSwitcher(dataset: Dataset, title: HTMLElement): void {
    const select = document.createElement("select");
    select.className = "dataset-source-select";
    select.setAttribute("aria-label", `Change ${dataset.label}`);
    const groups: readonly {
      readonly label: string;
      readonly sources: readonly (PointSource | TilesSource)[];
    }[] = [
      { label: "Point clouds", sources: pointPresets },
      {
        label: "3D Tiles",
        sources: tilePresets,
      },
    ];
    for (const group of groups) {
      const options = document.createElement("optgroup");
      options.label = group.label;
      for (const source of group.sources) {
        const option = document.createElement("option");
        option.value = locationKey(source.location!);
        option.textContent = source.label;
        options.append(option);
      }
      select.append(options);
    }
    const selectedValue = dataset.location
      ? locationKey(dataset.location)
      : "current";
    if (![...select.options].some((option) => option.value === selectedValue)) {
      const current = document.createElement("option");
      current.value = selectedValue;
      current.textContent = dataset.label;
      select.prepend(current);
    }
    const custom = document.createElement("option");
    custom.value = "custom";
    custom.textContent = "Custom source…";
    select.append(custom);
    select.value = selectedValue;
    for (const eventName of ["click", "pointerdown"]) {
      select.addEventListener(eventName, (event) => event.stopPropagation());
    }
    const status = document.createElement("span");
    status.className = "dataset-switch-status";
    status.setAttribute("role", "status");
    status.hidden = true;
    let selection = 0;
    const showStatus = (message: string) => {
      status.textContent = message;
      status.hidden = message === "";
    };
    select.addEventListener("change", () => {
      const wanted = select.value;
      const revision = ++selection;
      if (wanted === selectedValue || wanted === "custom") {
        operations.cancel(dataset.card);
        select.value = selectedValue;
        showStatus("");
        if (wanted === "custom") openDatasetDialog(dataset);
        return;
      }
      const location = parseLocation(wanted);
      const source = location ? sourceForLocation(location) : null;
      if (!source) return;
      sceneError = null;
      showStatus("Loading selected dataset…");
      void replaceDataset(dataset, source).catch((error: unknown) => {
        if (revision !== selection || !dataset.card.isConnected) return;
        select.value = selectedValue;
        if (error instanceof DOMException && error.name === "AbortError") {
          showStatus("");
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        showStatus(message);
      });
    });
    title.replaceWith(select);
    select.parentElement!.append(status);
  }

  const closeDialog = (): void => {
    dialog.close();
    replacing = null;
  };
  element<HTMLButtonElement>("#open-add-dataset").addEventListener(
    "click",
    () => openDatasetDialog(),
  );
  element<HTMLButtonElement>("#close-add-dataset").addEventListener(
    "click",
    closeDialog,
  );
  element<HTMLButtonElement>("#cancel-add-dataset").addEventListener(
    "click",
    closeDialog,
  );
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
  });

  function selectedSource(): PointSource | TilesSource {
    const points = datasetType.value === "points";
    if (sourceType.value === "preset") {
      const presets = points ? pointPresets : tilePresets;
      return presets[Number(presetSelect.value)]!;
    }
    if (sourceType.value === "url") {
      const value = urlInput.value.trim();
      if (!value)
        throw new Error(points ? "Enter a COPC URL." : "Enter a 3D Tiles URL.");
      return sourceForLocation({
        kind: points ? "points-url" : "tiles-url",
        value,
      })!;
    }
    const files = filesInput.files;
    if (!points)
      return { ...createLocalTilesSource([...(files ?? [])]), location: null };
    const file = files?.[0];
    if (!file) throw new Error("Choose a COPC file.");
    return { source: file, label: file.name, location: null };
  }

  addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    addError.textContent = "";
    const add = async (): Promise<void> => {
      const source = selectedSource();
      const name = nameInput.value.trim() || source.label;
      if (replacing) await replaceDataset(replacing, source, name);
      else await addDataset(source, name);
      nameInput.value = "";
      closeDialog();
    };
    void add().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return;
      addError.textContent =
        error instanceof Error ? error.message : String(error);
    });
  });

  const initial = async (): Promise<void> => {
    for (const [index, source] of initialSources.entries()) {
      const frame =
        index === 0 && (linkedSources.length === 0 || cameraParam == null);
      await addDataset(source, undefined, frame);
    }
    syncUrl();
  };
  // Observation is attached, not built in: the harness is a dynamic import a
  // session nobody is measuring never fetches, and everything it needs comes
  // through this handle rather than out of the explorer's internals.
  if (harnessRequested()) {
    void import("../harness").then(({ attachHarness }) => {
      attachHarness({
        preset,
        view: viewHost,
        benchmarkCamera: cameraParam != null,
        cacheStats: () => ({
          bytes: host.resources.cache.bytes,
          maxBytes: host.resources.cache.maxBytes,
        }),
        viewer: element<HTMLElement>("#viewer"),
        datasets: () =>
          datasets.map((dataset) => ({
            id: dataset.id,
            kind: dataset.kind,
            label: dataset.label,
            controls: dataset.controls,
            stats: () => dataset.stats(),
            activity: () => datasetActivity(dataset.stats()),
          })),
        loading: () => loading,
        error: () => sceneError,
        resetCamera: () => {
          if (datasets.length === 1) frameDataset(datasets[0]!);
          else viewHost.frameVisible();
        },
      });
    });
  }

  void initial().catch((error: unknown) => {
    if (error instanceof DOMException && error.name === "AbortError") return;
    reportSceneError(error);
  });
};

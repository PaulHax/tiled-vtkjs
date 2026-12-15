import type { SplatQuality } from "../tiles3d/webgpu/splatPageLayer";
import type { DecodeAssets } from "../assets/index";
import { IDENTITY, multiply, type Mat16 } from "../core/mat4";
import type { ImagerySource } from "../surface/imagery";
import type { RasterSource } from "../surface/rasterImagery";
import {
  createSceneFrame,
  ecefToSceneMatrix,
  type SceneFrame,
} from "../core/sceneFrame";
import { geodeticFromDegrees } from "../core/ellipsoid";
import type { SelectionEngine } from "../core/stream/selectionEngine";
import type { StreamedWorkRegistration } from "../core/streamedSceneCoordinator";
import {
  createSurfaceMember,
  type SurfaceMemberOptions,
} from "../surface/surfaceMember";
import {
  createTerrainSurfaceSource,
  type TerrainSource,
} from "../surface/terrainHeight";
import { tileKey } from "../core/webMercator";
import { createCopcWorkerTileSource } from "../points/copcWorkerTileSource";
import type { TileSource } from "../points/tileSource";
import { addPagedPointCloud } from "../points/webgpu/pointScene";
import type { PointPresentation } from "../points/pointPresentation";
import type { DecodeWorkerPoolHandle } from "../tiles3d/decode";
import {
  addPagedTileset,
  type PagedTilesetOptions,
} from "../tiles3d/webgpu/tilesetPages";
import type { ProjectedViews } from "../webgpu/projectedImages";
import type { SceneHost } from "../webgpu/sceneHost";
import { imageryPageOptions } from "../surface/webgpu/rasterPage";
import {
  createSurfaceLayer,
  type SurfaceLayer,
} from "../surface/webgpu/surfaceLayer";
import type { MemberPickResult } from "../core/streamedMember";
import type { SceneCamera } from "../core/sceneCamera";
import type { Attribution } from "../core/attribution";
import type { LoadedVectorBasemap, VectorBasemap } from "./vectorBasemap";
import { createLabelLayer, type LabelLayer } from "../vector/webgpu/labelLayer";

export type MountedContent<Value> = StreamedWorkRegistration & {
  readonly value: Value;
  readonly surface?: SurfaceLayer;
  readonly engine?: SelectionEngine;
  readonly attributions?: () => readonly Attribution[];
  readonly ignoredExtensions?: () => readonly string[];
  /** Each skipped style feature includes its path and reason. */
  readonly unsupportedStyleFeatures?: () => readonly string[];
  readonly googleCredits?: () => readonly (readonly string[])[] | undefined;
  readonly setPointBudget?: (points: number) => void;
  readonly resetCameraHistory?: () => void;
  readonly replacementPick?: (
    camera: SceneCamera,
    cssX: number,
    cssY: number,
  ) => MemberPickResult | undefined;
};

export type SceneContentContext = {
  readonly id: string;
  readonly frame: SceneFrame;
  readonly host: SceneHost;
  readonly projectedImages?: ProjectedViews;
  readonly assets: DecodeAssets;
  readonly tilesetWorkers: () => DecodeWorkerPoolHandle;
  readonly splatQuality?: SplatQuality;
  readonly signal: AbortSignal;
  readonly onError?: (error: unknown) => void;
};

export type SceneContent<Value = unknown> = {
  mount(
    context: SceneContentContext,
  ): MountedContent<Value> | Promise<MountedContent<Value>>;
};

type ImageryOptions = Omit<
  RasterSource,
  "template" | "maximumTiles" | "tileSize"
> & {
  readonly url: string;
  readonly tileSize?: number;
  readonly maximumTiles?: number;
  readonly attribution?: Attribution;
};

export const xyzImagery = ({
  url,
  tileSize = 256,
  maximumTiles = 256,
  ...options
}: ImageryOptions): RasterSource => ({
  ...options,
  template: url,
  tileSize,
  maximumTiles,
});

type TerrainRgbOptions = Partial<
  Omit<TerrainSource, "template" | "maxZoom">
> & {
  readonly url: string;
  readonly maxZoom: number;
};

export const terrainRgb = ({
  url,
  encoding = "terrain-rgb",
  tileSize = 256,
  reference = { kind: "ellipsoidal" },
  minimumHeight = -12_000,
  maximumHeight = 9_000,
  finestError = 2,
  ...options
}: TerrainRgbOptions): TerrainSource => ({
  ...options,
  template: url,
  encoding,
  tileSize,
  reference,
  minimumHeight,
  maximumHeight,
  finestError,
});

export type GlobeOptions = Omit<
  SurfaceMemberOptions,
  "frame" | "source" | "rasterLayers" | "releaseImagery" | "member"
> & {
  /** "backdrop" draws the surface behind all other scene content. Use it for a ground that stands in for missing elevation. */
  readonly depth?: "occluding" | "backdrop";
  readonly terrain?: TerrainSource;
  /** Place the base layer first and overlays last. */
  readonly imagery?: readonly (ImagerySource | VectorBasemap)[];
};

const isVectorMap = (
  item: ImagerySource | VectorBasemap,
): item is VectorBasemap => item.kind === "vector-basemap";

export const globe = ({
  depth = "occluding",
  terrain,
  imagery = [],
  maximumPatches = 384,
  geometry,
  ...options
}: GlobeOptions) => {
  const mountSurface = (
    {
      frame: frameState,
      host: viewHost,
      projectedImages,
      id: identifier,
      onError,
    }: SceneContentContext,
    imageryLayer: readonly ImagerySource[],
    basemaps: readonly LoadedVectorBasemap[],
  ) => {
    const reportError = options.onError ?? onError;
    const segments = geometry?.segments ?? terrain?.segments ?? 32;
    const source =
      terrain &&
      createTerrainSurfaceSource(frameState, { ...terrain, segments });
    const member = createSurfaceMember(viewHost.memberContext(), {
      ...options,
      onError: reportError,
      frame: frameState,
      member: identifier,
      geometry: { ...geometry, segments },
      source,
      rasterLayers: imageryLayer,
      releaseImagery: (layerIndex, payload) =>
        layer.releaseImagery(layerIndex, payload),
      maximumPatches,
    });
    const layer = createSurfaceLayer({
      depth,
      renderer: viewHost.renderer,
      device: viewHost.device,
      resources: viewHost.resources,
      projectedImages,
      terrainCoverage: viewHost.terrainCoverage.binding,
      replacementHeight: (point) =>
        viewHost.terrainCoverage.heightAt(frameState, point),
      onError: reportError,
      member: identifier,
      segments,
      capacity: maximumPatches,
      capMode: "stretch",
      referenceHeight: source?.referenceHeight,
      residentReferenceHeight: member.residentReferenceHeight,
      rasterLayers: imageryLayer.map(imageryPageOptions),
    });
    const color = [0.14, 0.22, 0.27, 1] as const;
    const registration = viewHost.addMember(
      member,
      layer,
      ({ drawn, rasterLayers }) =>
        layer.setEntries(
          drawn.map((draw) => ({
            ...draw,
            id: tileKey(draw.tile),
            colorA: color,
            colorB: color,
            split: 1,
            checks: 0,
          })),
          rasterLayers,
        ),
      { id: identifier },
    );
    const labelLayers = basemaps.flatMap(
      ({ source: inputSource, labels: captions }): LabelLayer[] => {
        const imageryIndex = imageryLayer.indexOf(inputSource);
        if (
          !captions ||
          imageryIndex < 0 ||
          !inputSource.style.layers.some(({ type }) => type === "symbol")
        )
          return [];
        const labelLayer = createLabelLayer({
          style: inputSource.style,
          surface: layer,
          imageryIndex,
          frame: frameState,
          device: viewHost.device,
          resources: viewHost.resources,
          onError: reportError,
        });
        viewHost.addLayer(labelLayer);
        return [labelLayer];
      },
    );
    const unsupportedFeatures = basemaps.flatMap(
      ({ unsupported: unsupportedFeatures }) =>
        unsupportedFeatures.map(({ path, reason }) => `${path}: ${reason}`),
    );
    return {
      ...registration,
      setActive(active: boolean) {
        registration.setActive(active);
        for (const labelLayer of labelLayers) labelLayer.setVisible(active);
      },
      release() {
        for (const labelLayer of labelLayers) viewHost.removeLayer(labelLayer);
        registration.release();
        for (const { source: inputSource } of basemaps) inputSource.dispose();
      },
      unsupportedStyleFeatures: () => unsupportedFeatures,
      surface: layer,
      engine: member.engine,
      resetCameraHistory: member.resetCameraHistory,
      value: {
        member,
        layer,
        /** Configured basemap symbols. */
        labels: labelLayers,
        setImagery(index: number, source: RasterSource) {
          member.setRasterSource(index, source);
        },
      },
      attributions: () => {
        const credits = layer.attributions();
        const attribution = terrain?.attribution;
        return attribution && layer.presentedFrame()?.entries.length
          ? [...credits, attribution]
          : credits;
      },
    };
  };
  const loadBasemaps = async (
    context: SceneContentContext,
    styles: readonly VectorBasemap[],
  ) => {
    // Wait for every load so a failed layer cannot strand another layer's workers.
    const results = await Promise.allSettled(
      styles.map(async (style) => style.load(context.signal)),
    );
    const basemaps = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    try {
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      context.signal.throwIfAborted();
      let next = 0;
      const sources = imagery.map((entry) =>
        isVectorMap(entry) ? basemaps[next++]!.source : entry,
      );
      return mountSurface(context, sources, basemaps);
    } catch (error) {
      for (const { source } of basemaps) source.dispose();
      throw error;
    }
  };
  return {
    mount(ctx: SceneContentContext) {
      const styles = imagery.filter(isVectorMap);
      return styles.length
        ? loadBasemaps(ctx, styles)
        : mountSurface(
            ctx,
            imagery.filter((entry) => !isVectorMap(entry)),
            [],
          );
    },
  };
};

const rdAnchors = [
  [92_600, 436_500, 4.4802686, 51.9134896, 43.603, -0.715364, 0.999936159],
  [84_100, 447_000, 4.3545773, 52.0068349, 43.509, -0.814977, 0.999940362],
  [121_000, 486_300, 4.8880409, 52.3635352, 42.998, -0.395081, 0.999918305],
] as const;

const rdMatrix = (frame: SceneFrame): Mat16 => {
  const radians = Math.PI / 180;
  const distance = (anchor: (typeof rdAnchors)[number]) =>
    Math.hypot(
      frame.origin.longitude - anchor[2] * radians,
      frame.origin.latitude - anchor[3] * radians,
    );
  const [x, y, lon, lat, height, convergence, gridScale] = rdAnchors.reduce(
    (nearest, anchor) =>
      distance(anchor) < distance(nearest) ? anchor : nearest,
  );
  const local = createSceneFrame(geodeticFromDegrees(lon, lat, height));
  const angle = convergence * radians;
  const scale = 1 / gridScale;
  const cos = Math.cos(angle) * scale;
  const sin = Math.sin(angle) * scale;
  const [ex, ey, ez] = local.east;
  const [nx, ny, nz] = local.north;
  const [ux, uy, uz] = local.up;
  const [ox, oy, oz] = local.originEcef;
  return multiply(
    ecefToSceneMatrix(frame),
    multiply(
      [ex, ey, ez, 0, nx, ny, nz, 0, ux, uy, uz, 0, ox, oy, oz, 1],
      [
        cos,
        -sin,
        0,
        0,
        sin,
        cos,
        0,
        0,
        0,
        0,
        scale,
        0,
        -(cos * x + sin * y),
        sin * x - cos * y,
        0,
        1,
      ],
    ),
  );
};

export type TilesetOptions = Partial<
  Omit<PagedTilesetOptions, "id" | "endpoint" | "wasm" | "active">
> & {
  readonly url: string;
  readonly attribution?: Attribution;
  readonly projectedImages?: boolean;
};

type PreparedTilesetMount = Pick<
  Parameters<typeof addPagedTileset>[1],
  "preparedRoot" | "requestProvider"
>;

export const mountTileset = (
  {
    url,
    attribution,
    projectedImages: applyImages,
    ...options
  }: TilesetOptions,
  {
    id,
    host,
    frame,
    assets,
    projectedImages,
    tilesetWorkers,
    splatQuality,
    onError,
  }: SceneContentContext,
  prepare: PreparedTilesetMount = {},
) => {
  const member = addPagedTileset(
    host,
    {
      ...options,
      ...prepare,
      projectedImages: applyImages ? projectedImages : undefined,
      id,
      endpoint: url,
      revision: options.revision ?? url,
      tilesetToScene: options.tilesetToScene ?? ecefToSceneMatrix(frame),
      terrainFrame: frame,
      wasm: assets.wasm,
      onError: options.onError ?? onError,
    },
    tilesetWorkers(),
    splatQuality,
  );
  return {
    setActive: member.setActive,
    release: member.release,
    engine: member.engine,
    value: member,
    ignoredExtensions: member.ignoredExtensions,
    googleCredits: member.googleCredits,
    replacementPick: member.replacementPick,
    attributions: () => {
      const credits = member.attributionCredits();
      return attribution && member.stats().renderer.drawnTiles
        ? [...credits, attribution]
        : credits;
    },
  };
};

export const tileset3d = (options: TilesetOptions) => ({
  mount: (context: SceneContentContext) => mountTileset(options, context),
});

export type CopcPointCloudOptions = (
  | { readonly url: string | Blob }
  | { readonly source: TileSource }
) & {
  readonly errorTarget?: number;
  readonly placement?: { readonly crs: "EPSG:28992" | "EPSG:4978" } | Mat16;
  readonly presentation?: PointPresentation;
  readonly attribution?: Attribution;
};

export const copcPointCloud = ({
  placement,
  presentation = { mode: "fixed", diameterCssPx: 2 },
  attribution,
  errorTarget,
  ...options
}: CopcPointCloudOptions) => ({
  async mount({
    id,
    host,
    frame,
    signal,
    assets,
    onError,
  }: SceneContentContext) {
    const source =
      "source" in options
        ? options.source
        : await createCopcWorkerTileSource({
            signal,
            source: options.url,
            createWorker: () =>
              new Worker(assets.copcWorker, { type: "module" }),
            lazPerfWasmUrl: assets.lazPerfWasm,
          });
    try {
      signal.throwIfAborted();
      const matrix =
        placement && "crs" in placement
          ? placement.crs === "EPSG:28992"
            ? rdMatrix(frame)
            : ecefToSceneMatrix(frame)
          : (placement ?? IDENTITY);
      const member = addPagedPointCloud(host, {
        id,
        source,
        placement: matrix,
        presentation,
        errorTarget,
        onError,
      });
      return {
        setActive: member.setActive,
        release: member.release,
        engine: member.engine,
        value: member,
        setPointBudget: member.setPointBudget,
        attributions: () =>
          attribution && member.stats().renderer.drawnPoints
            ? [attribution]
            : [],
      };
    } catch (error) {
      source.dispose?.();
      throw error;
    }
  },
});

import type { FrameContext } from "../../core/renderLayer";
import type { SceneCamera } from "../../core/sceneCamera";
import type { SceneFrame } from "../../core/sceneFrame";
import { sameSelectionCamera } from "../../core/selectionCamera";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import type { SurfaceLayer } from "../../surface/webgpu/surfaceLayer";
import type { VectorRenderTile } from "../renderTile";
import type { LoadedStyle } from "../style/loadStyle";
import { glyphRange, GLYPH_RANGE_SIZE } from "../symbols/glyphPbf";
import { createGlyphRanges } from "../symbols/glyphRanges";
import {
  createLabelProjection,
  type LabelProjection,
} from "../symbols/labelProjection";
import {
  commitPlacement,
  createLayoutCache,
  placeSymbols,
  QUAD_STRIDE,
  type GlyphAvailability,
  type LabelTile,
  type PlacementResult,
  type PlacementStep,
} from "../symbols/placement";
import { loadSprite, type Sprite } from "../symbols/sprite";
import type { VectorTileData } from "../tile/vectorTileData";
import { fetchVectorTile } from "../tile/vectorTileRequest";
import { createGlyphAtlas } from "./glyphAtlas";
import { createSpriteAtlas } from "./spriteAtlas";
import { createSymbolLayer, type SymbolLayer } from "./symbolLayer";

export type LabelLayerOptions = Readonly<{
  style: LoadedStyle;
  surface: Pick<
    SurfaceLayer,
    "presentedFrame" | "groundHeightAt" | "groundHeightRange"
  >;
  /** Surface slot for this imagery. */
  imageryIndex: number;
  frame: SceneFrame;
  device: () => GPUDevice | undefined;
  resources: ResourcePipeline;
  /** Defaults to devicePixelRatio. Values above 1 select @2x. */
  devicePixelRatio?: number;
  /** Placement time per frame (default 2 ms). */
  sliceMs?: number;
  /** During motion, start placements at least 300 ms apart by default. */
  placementInterval?: number;
  onError?: (cause: unknown) => void;
}>;

export type LabelLayerStats = Readonly<{
  placements: number;
  /** Slices in the most recent finished layout. */
  lastPlacementSlices: number;
  /** Elapsed work across its slices in ms. */
  lastPlacementMs: number;
  /** Longest slice in ms. */
  longestSliceMs: number;
  labelTiles: number;
  symbols: number;
  quads: number;
  /** Idle requires a finished layout and no outstanding assets. */
  settled: boolean;
}>;

export type LabelLayer = SymbolLayer & {
  stats(): LabelLayerStats;
};

/** A host may supply equivalent camera copies on successive frames. */
const sameView = (first: SceneCamera, second: SceneCamera) =>
  sameSelectionCamera(first, second) &&
  first.viewportCssPx[0] === second.viewportCssPx[0] &&
  first.viewportCssPx[1] === second.viewportCssPx[1];

type PlacementState = {
  step: PlacementStep & { readonly done: false };
  readonly projection: LabelProjection;
  slices: number;
  workMs: number;
};

/**
 * Place labels over displayed imagery. Retain the last layout while its successor runs
 * in slices. Changes to the view, imagery or assets trigger layout. Treat failed ranges
 * as empty.
 */
export const createLabelLayer = (settings: LabelLayerOptions): LabelLayer => {
  const {
    style: mapStyle,
    surface,
    frame: frameState,
    resources: assets,
  } = settings;
  const sliceMs = settings.sliceMs ?? 2;
  const interval = settings.placementInterval ?? 300;
  const deviceScale = settings.devicePixelRatio ?? globalThis.devicePixelRatio;
  const lifetime = new AbortController();
  const fontAtlas = createGlyphAtlas();
  const iconAtlas = createSpriteAtlas();
  const mapSymbols = createSymbolLayer({
    device: settings.device,
    resources: assets,
    glyphs: fontAtlas,
    sprite: iconAtlas,
    glyph: (fontFamily, charCode) => intervals?.glyph(fontFamily, charCode),
    onError: settings.onError,
  });

  const summary = (cause: unknown) => {
    if (!lifetime.signal.aborted) settings.onError?.(cause);
  };

  /** Route through the scene queue and map missing resources to 204. */
  const fetchResource = (
    href: string,
    init: { readonly signal?: AbortSignal },
  ) => {
    const ticket = assets.requests.enqueue({
      lane: "network",
      origin: new URL(href).origin,
      priority: () => 8,
      run: (abortSignal) =>
        fetchVectorTile(
          mapStyle.requestPolicy,
          href,
          init.signal
            ? AbortSignal.any([abortSignal, init.signal])
            : abortSignal,
        ),
    });
    const cancel = () => ticket.cancel();
    if (init.signal?.aborted) cancel();
    else init.signal?.addEventListener("abort", cancel, { once: true });
    return ticket.result
      .finally(() => init.signal?.removeEventListener("abort", cancel))
      .then((bytes) =>
        bytes.byteLength
          ? new Response(bytes, { status: 200 })
          : new Response(null, { status: 204 }),
      );
  };

  let glyphRevision = 0;
  const intervals = mapStyle.glyphs
    ? createGlyphRanges({
        url: mapStyle.glyphs,
        fetch: fetchResource,
        onError: summary,
        onRange() {
          glyphRevision += 1;
          assets.invalidate();
        },
      })
    : undefined;
  // A load stays pending until its result enters the cache.
  let loadInProgress = 0;
  const pendingRequest = (fontFamily: string, charCodes: Iterable<number>) => {
    if (!intervals) return;
    loadInProgress += 1;
    void intervals
      .load(fontFamily, charCodes)
      .catch(() => {})
      .finally(() => {
        loadInProgress -= 1;
        if (!lifetime.signal.aborted) assets.invalidate();
      });
  };

  let labelLayouts = createLayoutCache();
  let spriteImage: Sprite | undefined;
  let requestedSprite = false;
  let spriteRevision = 0;
  const requestSprite = () => {
    if (requestedSprite || !mapStyle.sprite) return;
    requestedSprite = true;
    loadInProgress += 1;
    loadSprite({
      url: mapStyle.sprite,
      pixelRatio: deviceScale,
      fetch: fetchResource,
      signal: lifetime.signal,
    })
      .then((loaded) => {
        if (lifetime.signal.aborted) return;
        spriteImage = loaded;
        labelLayouts = createLayoutCache();
        iconAtlas.add(loaded);
        mapSymbols.atlasChanged();
        spriteRevision += 1;
      }, summary)
      .finally(() => {
        loadInProgress -= 1;
        if (!lifetime.signal.aborted) assets.invalidate();
      });
  };

  const fontGlyph = (
    fontFamily: string,
    charCode: number,
  ): GlyphAvailability => {
    const found = intervals?.glyph(fontFamily, charCode);
    if (found) return found.metrics;
    const state =
      intervals?.state(fontFamily, glyphRange(charCode)) ?? "failed";
    return state === "loaded" || state === "failed" ? "absent" : "pending";
  };
  const iconImage = (fieldName: string) => spriteImage?.index.get(fieldName);

  const pendingGlyphs = new WeakSet<VectorTileData>();
  const tileKeys = new WeakMap<VectorTileData, number>();
  let nextTileKey = 0;
  const patchKeys = new WeakMap<object, number>();
  let nextPatchKey = 0;
  type Entries = NonNullable<
    ReturnType<typeof surface.presentedFrame>
  >["entries"];
  type Found = { tiles: LabelTile[]; signature: string } | undefined;
  let priorEntries: Entries | undefined;
  let lastTiles: Found;
  /** Refresh positions when visible source tiles or layout change. */
  const labelTiles = (items: Entries): Found => {
    if (items !== priorEntries) {
      priorEntries = items;
      lastTiles = collectLabelTiles(items);
    }
    return lastTiles;
  };
  const collectLabelTiles = (items: Entries): Found => {
    const tileSet = new Map<string, LabelTile>();
    const terrain: number[] = [];
    let drawn = false;
    for (const item of items) {
      let surfacePatch = patchKeys.get(item.patch);
      if (surfacePatch === undefined)
        patchKeys.set(item.patch, (surfacePatch = nextPatchKey++));
      terrain.push(surfacePatch);
      const bitmap = item.images?.[settings.imageryIndex];
      drawn ||= bitmap !== undefined;
      const painted = bitmap?.painted as VectorRenderTile | undefined;
      if (!painted?.data.symbols.length) continue;
      const { data: payload } = painted;
      const layoutZoom = Math.max(payload.tile.z, Math.floor(painted.zoom));
      let identifier = tileKeys.get(payload);
      if (identifier === undefined)
        tileKeys.set(payload, (identifier = nextTileKey++));
      const lookupKey = identifier + "@" + layoutZoom;
      if (tileSet.has(lookupKey)) continue;
      tileSet.set(lookupKey, { data: payload, layoutZoom });
      if (!pendingGlyphs.has(payload)) {
        pendingGlyphs.add(payload);
        for (const {
          fontStack: fontFamily,
          codePoints: charCodes,
        } of payload.glyphs)
          pendingRequest(fontFamily, charCodes);
      }
    }
    if (!drawn) return undefined;
    return {
      tiles: [...tileSet.values()],
      signature:
        [...tileSet.keys()].sort().join(",") +
        "|" +
        terrain.sort((first, second) => first - second).join(","),
    };
  };

  let visible = true;
  let placing: PlacementState | undefined;
  let prior: PlacementResult | undefined;
  let placed:
    | {
        camera: SceneCamera;
        signature: string;
        glyphs: number;
        sprite: number;
      }
    | undefined;
  let lastStartTime = -Infinity;
  let placementFrame = -1;
  let labelPlacements = 0;
  let lastSliceCount = 0;
  let placementTimeMs = 0;
  let maxSliceMs = 0;
  let numTiles = 0;
  let pending = false;

  const complete = (
    placedResult: PlacementResult,
    active: PlacementState,
    time: number,
  ) => {
    const output = commitPlacement(placedResult, prior, time);
    prior = output;
    labelPlacements += 1;
    lastSliceCount = active.slices;
    placementTimeMs = active.workMs;
    mapSymbols.setPlacement(output, active.projection.scenePoint);
    for (const {
      fontStack: fontFamily,
      ranges: required,
    } of output.neededGlyphs)
      pendingRequest(
        fontFamily,
        required.map((range) => range * GLYPH_RANGE_SIZE),
      );
  };

  const runSlice = (begin: number, advanceWidth: () => PlacementStep) => {
    const step = advanceWidth();
    const elapsed = performance.now() - begin;
    maxSliceMs = Math.max(maxSliceMs, elapsed);
    return { step, elapsed };
  };

  const place = (ctx: FrameContext) => {
    if (!visible || !settings.device()) return;
    requestSprite();
    const sliceStartedAt = performance.now();
    const shouldPause = () => performance.now() - sliceStartedAt >= sliceMs;
    // Only label surfaces showing vector data.
    const onScreen = surface.presentedFrame();
    const found = onScreen ? labelTiles(onScreen.entries) : undefined;
    const viewCamera = ctx.camera;
    // Finish this layout before switching views.
    const hasChanges =
      found !== undefined &&
      (!placed ||
        !sameView(placed.camera, viewCamera) ||
        placed.signature !== found.signature ||
        placed.glyphs !== glyphRevision ||
        placed.sprite !== spriteRevision);
    if (found) pending = hasChanges;
    if (placing) {
      const active = placing;
      const { step, elapsed } = runSlice(sliceStartedAt, () =>
        active.step.resume(shouldPause),
      );
      active.slices += 1;
      active.workMs += elapsed;
      if (step.done) {
        placing = undefined;
        complete(step.result, active, ctx.timestamp);
      } else active.step = step;
      if (placing || pending) assets.invalidate();
      return;
    }
    if (!found) return;
    const { tiles: tileSet, signature } = found;
    numTiles = tileSet.length;
    if (!hasChanges) return;
    if (ctx.timestamp - lastStartTime < interval) {
      assets.invalidate();
      return;
    }
    lastStartTime = ctx.timestamp;
    pending = false;
    placed = {
      camera: viewCamera,
      signature,
      glyphs: glyphRevision,
      sprite: spriteRevision,
    };
    const projected = createLabelProjection({
      frame: frameState,
      camera: viewCamera,
      heightAt: surface.groundHeightAt,
      heightRange: surface.groundHeightRange,
    });
    const [width, height] = viewCamera.viewportCssPx;
    const { step, elapsed } = runSlice(sliceStartedAt, () =>
      placeSymbols(
        {
          tiles: tileSet,
          layers: mapStyle.layers,
          layouts: labelLayouts,
          glyph: fontGlyph,
          icon: iconImage,
          project: projected.project,
          locateArea: projected.locateArea,
          viewport: { width, height },
          ...(prior ? { previous: prior } : {}),
          now: ctx.timestamp,
        },
        shouldPause,
      ),
    );
    const active: PlacementState = {
      step: step as PlacementState["step"],
      projection: projected,
      slices: 1,
      workMs: elapsed,
    };
    if (step.done) complete(step.result, active, ctx.timestamp);
    else {
      placing = active;
      assets.invalidate();
    }
  };

  return {
    ...mapSymbols,
    prepare(ctx) {
      // Uploads can cause a second prepare. Spend the frame budget only once.
      if (ctx.frame !== placementFrame) {
        placementFrame = ctx.frame;
        place(ctx);
      }
      mapSymbols.prepare(ctx);
    },
    commit(ctx) {
      mapSymbols.commit(ctx);
      // Placement precedes surface commit. Redraw if the visible tiles changed.
      const onScreen =
        visible && settings.device() ? surface.presentedFrame() : null;
      const found = onScreen ? labelTiles(onScreen.entries) : undefined;
      if (found && found.signature !== placed?.signature) {
        pending = true;
        assets.invalidate();
      }
    },
    setVisible(nextValue) {
      visible = nextValue;
      mapSymbols.setVisible(nextValue);
    },
    stats: () => ({
      placements: labelPlacements,
      lastPlacementSlices: lastSliceCount,
      lastPlacementMs: placementTimeMs,
      longestSliceMs: maxSliceMs,
      labelTiles: numTiles,
      symbols: prior?.symbols.length ?? 0,
      quads: (prior?.quads.length ?? 0) / QUAD_STRIDE,
      // New assets can change the layout.
      settled:
        !placing &&
        !pending &&
        loadInProgress === 0 &&
        (!placed ||
          (placed.glyphs === glyphRevision &&
            placed.sprite === spriteRevision)),
    }),
    dispose() {
      lifetime.abort();
      intervals?.dispose();
      mapSymbols.dispose();
    },
  };
};

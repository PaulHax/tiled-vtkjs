import { tileKey, type TileId } from "../../core/webMercator";
import { GeometryType, VECTOR_TILE_EXTENT } from "../mvt/vectorTile";
import type { CompiledLayer, FilterFeature } from "../style/compileStyle";
import {
  layerVisibleAt,
  type PremultipliedColor,
} from "../style/evaluatePaint";
import type { SymbolFeature, VectorTileData } from "../tile/vectorTileData";
import { featureSymbolString } from "../tile/symbolFeatures";
import { createCollisionGrid, type OverlapMode } from "./collisionGrid";
import { GLYPH_BORDER, glyphRange, type GlyphMetrics } from "./glyphPbf";
import {
  getAnchors,
  getCenterAnchor,
  labelNeedsFlip,
  placeAlongLine,
  type Anchor,
} from "./lineAnchors";
import { SYMBOL_CELLS, symbolIndexOf, symbolsNear } from "./symbolIndex";
import {
  ONE_EM,
  allowsLetterSpacing,
  shapeIcon,
  shapeText,
  type Mutable,
  type PositionedIcon,
  type Shaping,
  type SymbolAnchor,
  type TextJustify,
} from "./shaping";

/** CSS padding around collision boxes. */
export const VIEWPORT_PADDING = 100;

export const QUAD_STRIDE = 9;

/** Maximum overhang from the grid in CSS pixels. */
const SEARCH_MARGIN = 256;

/** Extra zoom range for ground-scale variation inside a cell. */
const ZOOM_PADDING = 0.5;

/** MapLibre transition time in ms. */
export const DEFAULT_FADE_DURATION = 300;

export type LabelTile = {
  readonly data: VectorTileData;
  /** Anchor, spacing and text layout use this whole zoom level. */
  readonly layoutZoom?: number;
};

export type ProjectedPoint = Readonly<{
  /** CSS x from the left edge. */
  x: number;
  /** CSS y from the top edge. */
  y: number;
  /** Ground scale expressed as zoom for a 512 px tile. */
  zoom: number;
}>;

/** Convert from an 8192-unit tile with y down. Hidden positions have no projection. */
export type SymbolProjection = (
  mapTile: TileId,
  localX: number,
  localY: number,
) => ProjectedPoint | undefined;

/** Bounds may lie behind the horizon or offscreen. Missing corners disable culling. */
export type AreaLocation = (
  mapTile: TileId,
  localX1: number,
  localY1: number,
  localX2: number,
  localY2: number,
) => readonly (ProjectedPoint | undefined)[];

/** Pending means the glyph may arrive later. Absent means the loaded range lacks it. */
export type GlyphAvailability = GlyphMetrics | "absent" | "pending";

export type IconMetrics = Readonly<{
  width: number;
  height: number;
  /** Sprite pixels per CSS pixel. */
  pixelRatio: number;
  sdf: boolean;
}>;

export type PlacementInput = Readonly<{
  tiles: readonly LabelTile[];
  layers: readonly CompiledLayer[];
  glyph: (fontFamily: string, charCode: number) => GlyphAvailability;
  icon: (fieldName: string) => IconMetrics | undefined;
  project: SymbolProjection;
  /** Uses projected corners unless supplied. */
  locateArea?: AreaLocation;
  /** CSS viewport dimensions. */
  viewport: { readonly width: number; readonly height: number };
  previous?: PlacementResult;
  /** Frame time in ms. */
  now: number;
  /** A new sprite needs a fresh cache. */
  layouts?: LayoutCache;
}>;

/** Lookup by tile, layout zoom and feature. */
export type LayoutCache = {
  readonly tiles: WeakMap<
    VectorTileData,
    Map<number, Map<number, SymbolLayout | null>>
  >;
};

export const createLayoutCache = (): LayoutCache => ({ tiles: new WeakMap() });

/** Fade linearly from the starting value for one duration. */
export type Fade = Readonly<{
  from: number;
  to: number;
  start: number;
}>;

export type SymbolAlignment = "viewport" | "map" | "line";

export type PlacedText = Readonly<{
  fontStack: string;
  /** Font size in CSS pixels. */
  size: number;
  /** Viewport labels stay upright. Map labels rotate with local east. */
  alignment: SymbolAlignment;
  firstQuad: number;
  quadCount: number;
  color: PremultipliedColor;
  haloColor: PremultipliedColor;
  haloWidth: number;
  haloBlur: number;
  fade: Fade;
}>;

export type PlacedIcon = Readonly<{
  name: string;
  /** Multiplier for the CSS icon size. */
  size: number;
  sdf: boolean;
  /** Only distance-field icons use tint and halo. */
  color: PremultipliedColor;
  haloColor: PremultipliedColor;
  haloWidth: number;
  haloBlur: number;
  firstQuad: number;
  quadCount: number;
  fade: Fade;
}>;

/** Identity persists through moves and fades. */
export type PlacedSymbol = Readonly<{
  key: string;
  layer: number;
  /** Local tile frame for symbol geometry. */
  tile: TileId;
  x: number;
  y: number;
  text?: PlacedText;
  icon?: PlacedIcon;
}>;

/** Unloaded glyph blocks per stack. */
export type NeededGlyphs = {
  readonly fontStack: string;
  /** Block indices in ascending order, 256 code points per block. */
  readonly ranges: readonly number[];
};

export type PlacementResult = Readonly<{
  /** Draw fading symbols last. */
  symbols: readonly PlacedSymbol[];
  /**
   * Each quad stores tile position and direction, then CSS offset and size before
   * rotation, then code point. Zero direction stays upright. Icons use -1. Glyph bounds
   * include GLYPH_BORDER.
   */
  quads: Float32Array;
  neededGlyphs: readonly NeededGlyphs[];
  time: number;
  identities: ReadonlyMap<string, readonly SymbolIdentity[]>;
}>;

export type SymbolIdentity = Readonly<{
  key: string;
  /** Unit-square Web Mercator coordinates. */
  worldX: number;
  worldY: number;
  z: number;
}>;

export type PlacementStep =
  | { readonly done: true; readonly result: PlacementResult }
  | {
      readonly done: false;
      /** Resume once. */
      readonly resume: (shouldPause: () => boolean) => PlacementStep;
    };

export const opacityAt = (
  fade: Fade,
  timestamp: number,
  duration: number,
): number =>
  fade.from +
  (fade.to - fade.from) *
    Math.min(
      1,
      Math.max(0, duration > 0 ? (timestamp - fade.start) / duration : 1),
    );

/** Begin transitions on the first rendered frame using prior visibility. */
export const commitPlacement = (
  output: PlacementResult,
  prior: PlacementResult | undefined,
  time: number,
): PlacementResult => {
  const before = new Map(
    (prior?.symbols ?? []).map((symbol) => [symbol.key, symbol]),
  );
  const retime = (transition: Fade, earlier: Fade | undefined): Fade => ({
    from: earlier
      ? opacityAt(earlier, time, DEFAULT_FADE_DURATION)
      : transition.from,
    to: transition.to,
    start: time,
  });
  return {
    ...output,
    time,
    symbols: output.symbols.map((symbol) => {
      const earlier = before.get(symbol.key);
      return {
        ...symbol,
        ...(symbol.text
          ? {
              text: {
                ...symbol.text,
                fade: retime(symbol.text.fade, earlier?.text?.fade),
              },
            }
          : {}),
        ...(symbol.icon
          ? {
              icon: {
                ...symbol.icon,
                fade: retime(symbol.icon.fade, earlier?.icon?.fade),
              },
            }
          : {}),
      };
    }),
  };
};

const FEATURE_TYPES = {
  point: GeometryType.Point,
  line: GeometryType.LineString,
  polygon: GeometryType.Polygon,
} as const;

const justifyForAnchor = (anchor: SymbolAnchor): TextJustify =>
  anchor.endsWith("right")
    ? "right"
    : anchor.endsWith("left")
      ? "left"
      : "center";

type PaintColor = { r: number; g: number; b: number; a: number };
const premultiplied = (item: unknown): PremultipliedColor => {
  const color = item as PaintColor | undefined;
  return color ? [color.r, color.g, color.b, color.a] : [0, 0, 0, 0];
};

type Bounds2D = [number, number, number, number];

/** Allow about two pixels of drift measured at the lower zoom. */
const CELLS_PER_TILE = VECTOR_TILE_EXTENT / 32;

type AnchorMatch = Omit<SymbolIdentity, "key">;

const matches = (a: AnchorMatch, b: AnchorMatch) => {
  const scaleFactor = 2 ** Math.min(a.z, b.z) * CELLS_PER_TILE;
  return (
    Math.abs(
      Math.floor(a.worldX * scaleFactor) - Math.floor(b.worldX * scaleFactor),
    ) <= 1 &&
    Math.abs(
      Math.floor(a.worldY * scaleFactor) - Math.floor(b.worldY * scaleFactor),
    ) <= 1
  );
};

type SymbolLayout = Readonly<{
  placement: "point" | "line" | "line-center";
  shaping?: Shaping;
  fontStack?: string;
  icon?: {
    readonly name: string;
    readonly metrics: IconMetrics;
    readonly box: PositionedIcon;
  };
  textOffset: readonly [number, number];
  textAlongLine: boolean;
  textAlignment: SymbolAlignment;
  /** Line labels follow the path and map labels follow local east. */
  iconAlignment: SymbolAlignment;
  keepUpright: boolean;
  textPadding: number;
  iconPadding: readonly [number, number, number, number];
  textOverlap: OverlapMode;
  iconOverlap: OverlapMode;
  textIgnorePlacement: boolean;
  iconIgnorePlacement: boolean;
  textOptional: boolean;
  iconOptional: boolean;
  spacing: number;
  anchors: readonly SymbolOrigin[];
}>;

type SymbolOrigin = Readonly<{
  anchor: Anchor | { readonly x: number; readonly y: number };
  first: number;
  end: number;
}>;

type PlacementCandidate = Readonly<{
  tileIndex: number;
  symbol: SymbolFeature;
  index: number;
}>;

const layoutZoomOf = (mapTile: LabelTile) =>
  mapTile.layoutZoom ?? mapTile.data.tile.z;

const compareTiles = (a: LabelTile, b: LabelTile) => {
  return (
    layoutZoomOf(b) - layoutZoomOf(a) ||
    b.data.tile.z - a.data.tile.z ||
    a.data.tile.x - b.data.tile.x ||
    a.data.tile.y - b.data.tile.y
  );
};

const evaluateLayout = (
  mapLayer: CompiledLayer,
  fieldName: string,
  zoomLevel: number,
  mapFeature: FilterFeature,
): unknown =>
  mapLayer.layout[fieldName]!.evaluate({ zoom: zoomLevel }, mapFeature);

const paintValue = (
  mapLayer: CompiledLayer,
  fieldName: string,
  zoomLevel: number,
  mapFeature: FilterFeature,
): unknown =>
  mapLayer.paint[fieldName]!.evaluate({ zoom: zoomLevel }, mapFeature);

/** Return a continuation between symbols to spread placement across frames. */
export const placeSymbols = (
  sourceData: PlacementInput,
  shouldPause: () => boolean,
): PlacementStep => {
  const generator = placement(sourceData);
  const execute = (pause: () => boolean): PlacementStep => {
    for (;;) {
      const nextValue = generator.next();
      if (nextValue.done) return { done: true, result: nextValue.value };
      if (pause()) return { done: false, resume: execute };
    }
  };
  return execute(shouldPause);
};

function* placement(
  sourceData: PlacementInput,
): Generator<void, PlacementResult> {
  const {
    layers: mapLayers,
    viewport: viewRect,
    project,
    now: timestamp,
  } = sourceData;
  const areaAnchor: AreaLocation =
    sourceData.locateArea ??
    ((mapTile, x1, y1, x2, y2) =>
      x1 === x2 && y1 === y2
        ? [project(mapTile, x1, y1)]
        : [
            project(mapTile, x1, y1),
            project(mapTile, x2, y1),
            project(mapTile, x1, y2),
            project(mapTile, x2, y2),
          ]);
  const prior = sourceData.previous;
  const tiles = [...sourceData.tiles].sort(compareTiles);
  const cellGrid = createCollisionGrid(
    viewRect.width + 2 * VIEWPORT_PADDING,
    viewRect.height + 2 * VIEWPORT_PADDING,
  );
  const right = viewRect.width + VIEWPORT_PADDING;
  const bottom = viewRect.height + VIEWPORT_PADDING;
  const insideGrid = ([x1, y1, x2, y2]: Bounds2D) =>
    x2 >= 0 &&
    x1 < viewRect.width + 2 * VIEWPORT_PADDING &&
    y2 >= 0 &&
    y1 < viewRect.height + 2 * VIEWPORT_PADDING;
  const offscreen = ([x1, y1, x2, y2]: Bounds2D) =>
    x2 < VIEWPORT_PADDING ||
    x1 >= right ||
    y2 < VIEWPORT_PADDING ||
    y1 > bottom;

  const rectangles: number[] = [];
  const mapSymbols: PlacedSymbol[] = [];
  const required = new Map<string, Set<number>>();
  const symbolIds = new Map<string, SymbolIdentity[]>();
  const assignedKeys = new Set<string>();
  const visited = new Map<
    string,
    { identity: SymbolIdentity; tile: number }[]
  >();

  const need = (fontFamily: string, charCode: number) => {
    let intervals = required.get(fontFamily);
    if (!intervals) required.set(fontFamily, (intervals = new Set()));
    intervals.add(glyphRange(charCode));
  };

  const computeLayout = (
    mapTile: LabelTile,
    mapLayer: CompiledLayer,
    labelSymbol: SymbolFeature,
    mapFeature: FilterFeature,
  ): SymbolLayout | "pending" | undefined => {
    const payload = mapTile.data;
    const zoomLevel = layoutZoomOf(mapTile);
    const layoutValue = (name: string) =>
      evaluateLayout(mapLayer, name, zoomLevel, mapFeature);
    const placement = layoutValue(
      "symbol-placement",
    ) as SymbolLayout["placement"];
    const resolveAlignment = (rotation: string): SymbolAlignment =>
      placement !== "point" && (rotation === "map" || rotation === "auto")
        ? "line"
        : rotation === "map"
          ? "map"
          : "viewport";
    const textAlignment = resolveAlignment(
      layoutValue("text-rotation-alignment") as string,
    );
    const followsLine = textAlignment === "line";
    const iconAlignment = resolveAlignment(
      layoutValue("icon-rotation-alignment") as string,
    );
    const offset = layoutValue("text-offset") as [number, number];
    const labelOffset: [number, number] = [
      offset[0] * ONE_EM,
      offset[1] * ONE_EM,
    ];

    let shapedText: Shaping | undefined;
    if (labelSymbol.text !== undefined && labelSymbol.fontStack !== undefined) {
      const fontFamily = labelSymbol.fontStack;
      let inFlight = false;
      for (const char of labelSymbol.text) {
        const charCode = char.codePointAt(0)!;
        if (sourceData.glyph(fontFamily, charCode) === "pending") {
          need(fontFamily, charCode);
          inFlight = true;
        }
      }
      if (inFlight) return "pending";
      const lookup = (charCode: number) => {
        const fontGlyph = sourceData.glyph(fontFamily, charCode);
        return typeof fontGlyph === "object" ? fontGlyph : undefined;
      };
      const textAnchor = layoutValue("text-anchor") as SymbolAnchor;
      const justification = followsLine
        ? "center"
        : (layoutValue("text-justify") as TextJustify | "auto");
      const letterSpacing =
        (layoutValue("text-letter-spacing") as number) * ONE_EM;
      shapedText = shapeText(labelSymbol.text, lookup, {
        maxWidth:
          placement === "point"
            ? (layoutValue("text-max-width") as number) * ONE_EM
            : Infinity,
        lineHeight: (layoutValue("text-line-height") as number) * ONE_EM,
        anchor: textAnchor,
        justify:
          justification === "auto"
            ? justifyForAnchor(textAnchor)
            : justification,
        spacing: allowsLetterSpacing(labelSymbol.text) ? letterSpacing : 0,
        offset: labelOffset,
      });
    }

    let iconImage: SymbolLayout["icon"];
    const fieldName = featureSymbolString(
      mapLayer,
      "icon-image",
      zoomLevel,
      mapFeature,
    );
    const measurements = fieldName ? sourceData.icon(fieldName) : undefined;
    if (measurements)
      iconImage = {
        name: fieldName,
        metrics: measurements,
        box: shapeIcon(
          measurements.width / measurements.pixelRatio,
          measurements.height / measurements.pixelRatio,
          layoutValue("icon-offset") as [number, number],
          layoutValue("icon-anchor") as SymbolAnchor,
        ),
      };
    if (!shapedText && !iconImage) return undefined;

    const overscaling = 2 ** Math.max(0, zoomLevel - payload.tile.z);
    const tileScaleFactor = VECTOR_TILE_EXTENT / (512 * overscaling);
    const spacing = tileScaleFactor * (layoutValue("symbol-spacing") as number);
    const anchors: SymbolOrigin[] = [];
    if (placement === "point") {
      for (let point = 0; point < labelSymbol.pointCount; point++)
        anchors.push({
          anchor: {
            x: payload.symbolCoordinates[2 * (labelSymbol.pointFirst + point)]!,
            y: payload.symbolCoordinates[
              2 * (labelSymbol.pointFirst + point) + 1
            ]!,
          },
          first: 0,
          end: 0,
        });
    } else {
      const maxTextSize = evaluateLayout(
        mapLayer,
        "text-size",
        18,
        mapFeature,
      ) as number;
      const settings = {
        spacing,
        maxAngle: ((layoutValue("text-max-angle") as number) / 180) * Math.PI,
        ...(shapedText
          ? { textWidth: shapedText.right - shapedText.left }
          : {}),
        ...(iconImage
          ? { iconWidth: iconImage.box.right - iconImage.box.left }
          : {}),
        glyphSize: ONE_EM,
        boxScale: (tileScaleFactor * maxTextSize) / ONE_EM,
        overscaling,
        extent: VECTOR_TILE_EXTENT,
      };
      for (let piece = 0; piece < labelSymbol.partCount; piece++) {
        const first = payload.symbolParts[labelSymbol.firstPart + piece]!;
        const stop = payload.symbolParts[labelSymbol.firstPart + piece + 1]!;
        if (stop - first < 2) continue;
        const match =
          placement === "line"
            ? getAnchors(payload.symbolCoordinates, first, stop, settings)
            : [
                getCenterAnchor(
                  payload.symbolCoordinates,
                  first,
                  stop,
                  settings,
                ),
              ].filter(
                (anchorPoint): anchorPoint is Anchor =>
                  anchorPoint !== undefined,
              );
        for (const anchorPoint of match)
          anchors.push({ anchor: anchorPoint, first, end: stop });
      }
    }
    const padding = layoutValue("icon-padding") as { values: number[] };
    return {
      placement,
      ...(shapedText
        ? { shaping: shapedText, fontStack: labelSymbol.fontStack! }
        : {}),
      ...(iconImage ? { icon: iconImage } : {}),
      textOffset: labelOffset,
      textAlongLine: followsLine,
      textAlignment,
      iconAlignment,
      keepUpright: layoutValue("text-keep-upright") as boolean,
      textPadding: layoutValue("text-padding") as number,
      iconPadding: [
        padding.values[0]!,
        padding.values[1]!,
        padding.values[2]!,
        padding.values[3]!,
      ],
      textOverlap: (layoutValue("text-allow-overlap") as boolean)
        ? "always"
        : "never",
      iconOverlap: (layoutValue("icon-allow-overlap") as boolean)
        ? "always"
        : "never",
      textIgnorePlacement: layoutValue("text-ignore-placement") as boolean,
      iconIgnorePlacement: layoutValue("icon-ignore-placement") as boolean,
      textOptional: layoutValue("text-optional") as boolean,
      iconOptional: layoutValue("icon-optional") as boolean,
      spacing,
      anchors,
    };
  };

  const layouts = sourceData.layouts ?? createLayoutCache();
  const cachedLayout = (
    mapTile: LabelTile,
    mapLayer: CompiledLayer,
    labelSymbol: SymbolFeature,
    itemIndex: number,
    mapFeature: FilterFeature,
  ): SymbolLayout | undefined => {
    const zoomLevel = layoutZoomOf(mapTile);
    let zooms = layouts.tiles.get(mapTile.data);
    if (!zooms) layouts.tiles.set(mapTile.data, (zooms = new Map()));
    let byFeature = zooms.get(zoomLevel);
    if (!byFeature) zooms.set(zoomLevel, (byFeature = new Map()));
    const retained = byFeature.get(itemIndex);
    if (retained !== undefined) return retained ?? undefined;
    const layoutSpec = computeLayout(
      mapTile,
      mapLayer,
      labelSymbol,
      mapFeature,
    );
    // Partial layouts expire when their missing glyphs arrive.
    if (layoutSpec === "pending") return undefined;
    byFeature.set(itemIndex, layoutSpec ?? null);
    return layoutSpec;
  };

  const symbolKey = (
    identityKey: string,
    identity: AnchorMatch,
    fallback: string,
  ): string => {
    for (const option of prior?.identities.get(identityKey) ?? [])
      if (!assignedKeys.has(option.key) && matches(option, identity))
        return option.key;
    let lookupKey = fallback;
    for (let suffix = 1; assignedKeys.has(lookupKey); suffix++)
      lookupKey = fallback + "#" + suffix;
    return lookupKey;
  };

  const previousSymbols = new Map<string, PlacedSymbol>();
  for (const symbol of prior?.symbols ?? [])
    previousSymbols.set(symbol.key, symbol);
  const symbolFade = (
    lookupKey: string,
    category: "text" | "icon",
    placed: boolean,
    skip: boolean,
  ): Fade | undefined => {
    const before = previousSymbols.get(lookupKey)?.[category]?.fade;
    const from = before
      ? opacityAt(before, timestamp, DEFAULT_FADE_DURATION)
      : 0;
    const to = placed ? 1 : 0;
    if (from === 0 && to === 0) return undefined;
    return {
      from: skip && placed && !before ? to : from,
      to,
      start: timestamp,
    };
  };

  const emitQuads = (
    inputSource: ArrayLike<number>,
    firstItem: number,
    count: number,
  ) => {
    const begin = rectangles.length / QUAD_STRIDE;
    for (
      let itemIndex = firstItem * QUAD_STRIDE;
      itemIndex < (firstItem + count) * QUAD_STRIDE;
      itemIndex++
    )
      rectangles.push(inputSource[itemIndex]!);
    return begin;
  };

  type SymbolPlacement = {
    textVisible: boolean;
    iconVisible: boolean;
    offscreen: boolean;
    text?: Omit<PlacedText, "fade" | "firstQuad">;
    icon?: Omit<PlacedIcon, "fade" | "firstQuad">;
    /** Emit visible text before its icon. */
    quads: number[];
  };

  const layoutSymbol = (
    mapTile: LabelTile,
    mapLayer: CompiledLayer,
    mapFeature: FilterFeature,
    layoutSpec: SymbolLayout,
    anchorPoint: Anchor | { x: number; y: number },
    firstItem: number,
    stop: number,
  ): SymbolPlacement => {
    const tileId = mapTile.data.tile;
    const isHidden = {
      textVisible: false,
      iconVisible: false,
      offscreen: false,
      quads: [],
    };
    const midpoint = project(tileId, anchorPoint.x, anchorPoint.y);
    if (!midpoint) return isHidden;
    const zoomLevel = midpoint.zoom;
    if (!layerVisibleAt(mapLayer, zoomLevel)) return isHidden;
    const pixelsPerUnit =
      (512 * 2 ** (zoomLevel - tileId.z)) / VECTOR_TILE_EXTENT;
    const gridX = midpoint.x + VIEWPORT_PADDING;
    const gridY = midpoint.y + VIEWPORT_PADDING;
    const { shaping: shapedText, icon: iconImage } = layoutSpec;

    let textBoxes: Bounds2D[] | undefined;
    let glyphQuads: number[] | undefined;
    let fontSize = 0;
    if (shapedText) {
      fontSize = evaluateLayout(
        mapLayer,
        "text-size",
        zoomLevel,
        mapFeature,
      ) as number;
      const scaleFactor = fontSize / ONE_EM;
      const padding = layoutSpec.textPadding;
      if (layoutSpec.textAlongLine && "segment" in anchorPoint) {
        const fontGlyphs = shapedText.lines.flatMap(
          (pathLine) => pathLine.glyphs,
        );
        const lineOffset = layoutSpec.textOffset[0] * scaleFactor;
        const glyphPosition = (glyphIndex: number, flip: boolean) => {
          const fontGlyph = fontGlyphs[glyphIndex]!;
          const along =
            (fontGlyph.x + fontGlyph.metrics.advance / 2) * scaleFactor;
          const combinedBounds = flip ? along - lineOffset : along + lineOffset;
          return placeAlongLine(
            mapTile.data.symbolCoordinates,
            firstItem,
            stop,
            anchorPoint,
            combinedBounds / pixelsPerUnit,
            flip,
          );
        };
        let reverseDirection = false;
        if (layoutSpec.keepUpright && fontGlyphs.length > 0) {
          const firstGlyph = glyphPosition(0, false);
          const lastGlyph = glyphPosition(fontGlyphs.length - 1, false);
          if (firstGlyph && lastGlyph) {
            let a = project(tileId, firstGlyph.x, firstGlyph.y);
            let second = project(tileId, lastGlyph.x, lastGlyph.y);
            if (fontGlyphs.length === 1) {
              a = midpoint;
              const segmentEnd = anchorPoint.segment + 1;
              second = project(
                tileId,
                mapTile.data.symbolCoordinates[2 * (firstItem + segmentEnd)]!,
                mapTile.data.symbolCoordinates[
                  2 * (firstItem + segmentEnd) + 1
                ]!,
              );
            }
            if (a && second && labelNeedsFlip(a.x, second.x))
              reverseDirection = true;
          }
        }
        const positions = fontGlyphs.map((_, index) =>
          glyphPosition(index, reverseDirection),
        );
        if (positions.every((location) => location !== undefined)) {
          const height =
            Math.max(10, shapedText.bottom - shapedText.top) * scaleFactor;
          const halfSize = height / 2 + padding;
          // Use each glyph's own vertical direction.
          const offsetY = layoutSpec.textOffset[1] * scaleFactor;
          const step = 1 / pixelsPerUnit;
          textBoxes = [];
          glyphQuads = [];
          for (let itemIndex = 0; itemIndex < fontGlyphs.length; itemIndex++) {
            const fontGlyph = fontGlyphs[itemIndex]!;
            const location = positions[itemIndex]!;
            const screenPoint = project(tileId, location.x, location.y);
            if (!screenPoint) {
              textBoxes = undefined;
              glyphQuads = undefined;
              break;
            }
            let sx = screenPoint.x + VIEWPORT_PADDING;
            let sy = screenPoint.y + VIEWPORT_PADDING;
            if (offsetY !== 0) {
              const nextPoint = project(
                tileId,
                location.x + Math.cos(location.angle) * step,
                location.y + Math.sin(location.angle) * step,
              );
              if (nextPoint) {
                const tx = nextPoint.x - screenPoint.x;
                const ty = nextPoint.y - screenPoint.y;
                const spanLength = Math.hypot(tx, ty);
                if (spanLength > 0) {
                  sx -= (ty / spanLength) * offsetY;
                  sy += (tx / spanLength) * offsetY;
                }
              }
            }
            textBoxes.push([
              sx - halfSize,
              sy - halfSize,
              sx + halfSize,
              sy + halfSize,
            ]);
            const { metrics: measurements } = fontGlyph;
            if (measurements.width > 0 && measurements.height > 0)
              glyphQuads.push(
                location.x,
                location.y,
                Math.cos(location.angle),
                Math.sin(location.angle),
                (measurements.left - GLYPH_BORDER - measurements.advance / 2) *
                  scaleFactor,
                (fontGlyph.y -
                  measurements.top -
                  GLYPH_BORDER +
                  layoutSpec.textOffset[1]) *
                  scaleFactor,
                (measurements.width + 2 * GLYPH_BORDER) * scaleFactor,
                (measurements.height + 2 * GLYPH_BORDER) * scaleFactor,
                fontGlyph.codePoint,
              );
          }
        }
      } else if (!layoutSpec.textAlongLine) {
        let rect: Bounds2D = [
          shapedText.left * scaleFactor - padding,
          shapedText.top * scaleFactor - padding,
          shapedText.right * scaleFactor + padding,
          shapedText.bottom * scaleFactor + padding,
        ];
        let tangentAlongX = 0;
        if (layoutSpec.textAlignment === "map") {
          const step = 1 / pixelsPerUnit;
          const east = project(tileId, anchorPoint.x + step, anchorPoint.y);
          if (east) {
            const angle = Math.atan2(east.y - midpoint.y, east.x - midpoint.x);
            const cosine = Math.cos(angle);
            const sine = Math.sin(angle);
            const cornerPoints = [
              [rect[0], rect[1]],
              [rect[2], rect[1]],
              [rect[0], rect[3]],
              [rect[2], rect[3]],
            ].map(([localX, localY]) => [
              localX! * cosine - localY! * sine,
              localX! * sine + localY! * cosine,
            ]);
            rect = [
              Math.min(...cornerPoints.map(([localX]) => localX!)),
              Math.min(...cornerPoints.map(([, localY]) => localY!)),
              Math.max(...cornerPoints.map(([localX]) => localX!)),
              Math.max(...cornerPoints.map(([, localY]) => localY!)),
            ];
            tangentAlongX = 1;
          }
        }
        textBoxes = [
          [gridX + rect[0], gridY + rect[1], gridX + rect[2], gridY + rect[3]],
        ];
        glyphQuads = [];
        for (const pathLine of shapedText.lines)
          for (const fontGlyph of pathLine.glyphs) {
            const { metrics: measurements } = fontGlyph;
            if (measurements.width === 0 || measurements.height === 0) continue;
            glyphQuads.push(
              anchorPoint.x,
              anchorPoint.y,
              tangentAlongX,
              0,
              (fontGlyph.x +
                measurements.left -
                GLYPH_BORDER +
                layoutSpec.textOffset[0]) *
                scaleFactor,
              (fontGlyph.y -
                measurements.top -
                GLYPH_BORDER +
                layoutSpec.textOffset[1]) *
                scaleFactor,
              (measurements.width + 2 * GLYPH_BORDER) * scaleFactor,
              (measurements.height + 2 * GLYPH_BORDER) * scaleFactor,
              fontGlyph.codePoint,
            );
          }
      }
    }

    let iconBox: Bounds2D | undefined;
    let iconScale = 0;
    if (iconImage) {
      iconScale = evaluateLayout(
        mapLayer,
        "icon-size",
        zoomLevel,
        mapFeature,
      ) as number;
      const [top, rightPad, bottomPad, left] = layoutSpec.iconPadding;
      iconBox = [
        gridX + iconImage.box.left * iconScale - left,
        gridY + iconImage.box.top * iconScale - top,
        gridX + iconImage.box.right * iconScale + rightPad,
        gridY + iconImage.box.bottom * iconScale + bottomPad,
      ];
    }

    const textAlways = layoutSpec.textOverlap === "always";
    const iconAlways = layoutSpec.iconOverlap === "always";
    const hasText = shapedText !== undefined;
    const hasIcon = iconImage !== undefined;
    const forceText =
      textAlways && (iconAlways || !hasIcon || layoutSpec.iconOptional);
    const forceIcon =
      iconAlways && (textAlways || !hasText || layoutSpec.textOptional);

    let layoutText = false;
    let textOutsideView = true;
    if (textBoxes && textBoxes.length > 0) {
      const intersectsGrid = textBoxes.some(insideGrid);
      layoutText =
        intersectsGrid &&
        (textAlways ||
          !textBoxes.some((rect) =>
            cellGrid.hitTest(...rect, layoutSpec.textOverlap),
          ));
      textOutsideView = textBoxes.every(offscreen);
    }
    let layoutIcon = false;
    let iconOutsideView = true;
    if (iconBox) {
      layoutIcon =
        insideGrid(iconBox) &&
        (iconAlways || !cellGrid.hitTest(...iconBox, layoutSpec.iconOverlap));
      iconOutsideView = offscreen(iconBox);
    }

    if (hasIcon && !layoutSpec.iconOptional) layoutText &&= layoutIcon;
    if (hasText && !layoutSpec.textOptional) layoutIcon &&= layoutText;

    if (layoutText && textBoxes && !layoutSpec.textIgnorePlacement)
      for (const rect of textBoxes)
        cellGrid.insert(...rect, layoutSpec.textOverlap);
    if (layoutIcon && iconBox && !layoutSpec.iconIgnorePlacement)
      cellGrid.insert(...iconBox, layoutSpec.iconOverlap);

    const showText =
      hasText && (layoutText || forceText) && glyphQuads !== undefined;
    const iconVisible = hasIcon && (layoutIcon || forceIcon);
    const output: SymbolPlacement = {
      textVisible: showText,
      iconVisible,
      offscreen: textOutsideView && iconOutsideView,
      quads: glyphQuads ?? [],
    };
    if (shapedText && glyphQuads) {
      output.text = {
        fontStack: layoutSpec.fontStack!,
        size: fontSize,
        alignment: layoutSpec.textAlignment,
        quadCount: glyphQuads.length / QUAD_STRIDE,
        color: premultiplied(
          paintValue(mapLayer, "text-color", zoomLevel, mapFeature),
        ),
        haloColor: premultiplied(
          paintValue(mapLayer, "text-halo-color", zoomLevel, mapFeature),
        ),
        haloWidth: paintValue(
          mapLayer,
          "text-halo-width",
          zoomLevel,
          mapFeature,
        ) as number,
        haloBlur: paintValue(
          mapLayer,
          "text-halo-blur",
          zoomLevel,
          mapFeature,
        ) as number,
      };
    }
    if (iconImage) {
      let dx = 0;
      let dy = 0;
      if (layoutSpec.iconAlignment === "line" && "angle" in anchorPoint) {
        dx = Math.cos(anchorPoint.angle);
        dy = Math.sin(anchorPoint.angle);
      } else if (layoutSpec.iconAlignment === "map") dx = 1;
      output.quads.push(
        anchorPoint.x,
        anchorPoint.y,
        dx,
        dy,
        iconImage.box.left * iconScale,
        iconImage.box.top * iconScale,
        (iconImage.box.right - iconImage.box.left) * iconScale,
        (iconImage.box.bottom - iconImage.box.top) * iconScale,
        -1,
      );
      const sdf = iconImage.metrics.sdf;
      const paintSpec = (fieldName: string) =>
        sdf
          ? paintValue(mapLayer, fieldName, zoomLevel, mapFeature)
          : undefined;
      output.icon = {
        name: iconImage.name,
        size: iconScale,
        sdf,
        color: premultiplied(paintSpec("icon-color")),
        haloColor: premultiplied(paintSpec("icon-halo-color")),
        haloWidth: Number(paintSpec("icon-halo-width") ?? 0),
        haloBlur: Number(paintSpec("icon-halo-blur") ?? 0),
        quadCount: 1,
      };
    }
    return output;
  };

  const margin = VIEWPORT_PADDING + SEARCH_MARGIN;
  type ZoomRange = { min: number; max: number };
  const zoomRange = (
    tile: TileId,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): ZoomRange | null => {
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    let min = Infinity,
      max = -Infinity;
    for (const point of areaAnchor(tile, x1, y1, x2, y2)) {
      // Missing corners prevent reliable rejection.
      if (!point) return { min: -Infinity, max: Infinity };
      left = Math.min(left, point.x);
      top = Math.min(top, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
      min = Math.min(min, point.zoom);
      max = Math.max(max, point.zoom);
    }
    if (
      right < -margin ||
      left > viewRect.width + margin ||
      bottom < -margin ||
      top > viewRect.height + margin
    )
      return null;
    return { min: min - ZOOM_PADDING, max: max + ZOOM_PADDING };
  };
  const cellSize = VECTOR_TILE_EXTENT / SYMBOL_CELLS;
  // Project each occupied cell once for all layers of the tile.
  const occupiedCells = tiles.map(() => new Map<number, ZoomRange | null>());

  for (let layerIndex = mapLayers.length - 1; layerIndex >= 0; layerIndex--) {
    const mapLayer = mapLayers[layerIndex]!;
    if (mapLayer.type !== "symbol") continue;
    const visible = (range: ZoomRange | null) =>
      range !== null &&
      range.max >= mapLayer.minzoom &&
      range.min < mapLayer.maxzoom;
    const choices: PlacementCandidate[] = [];
    let ordered = false;
    for (const [tileIndex, mapTile] of tiles.entries()) {
      const tileId = mapTile.data.tile;
      const cells = occupiedCells[tileIndex]!;
      const near = symbolsNear(
        symbolIndexOf(mapTile.data),
        layerIndex,
        (cell) => {
          let range = cells.get(cell);
          if (range === undefined) {
            const x = (cell % SYMBOL_CELLS) * cellSize;
            const y = Math.floor(cell / SYMBOL_CELLS) * cellSize;
            range = zoomRange(tileId, x, y, x + cellSize, y + cellSize);
            cells.set(cell, range);
          }
          return visible(range);
        },
        (x1, y1, x2, y2) => visible(zoomRange(tileId, x1, y1, x2, y2)),
      );
      for (const itemIndex of near) {
        const symbol = mapTile.data.symbols[itemIndex]!;
        if (symbol.sortKey !== undefined) ordered = true;
        choices.push({ tileIndex, symbol, index: itemIndex });
      }
      yield;
    }
    if (ordered)
      choices.sort((a, b) => (a.symbol.sortKey ?? 0) - (b.symbol.sortKey ?? 0));
    const lineAnchorsByText = new Map<string, { x: number; y: number }[]>();

    for (const { tileIndex, symbol, index } of choices) {
      const mapTile = tiles[tileIndex]!;
      const tileId = mapTile.data.tile;
      const mapFeature: FilterFeature = {
        type: FEATURE_TYPES[symbol.type],
        ...(symbol.id !== undefined ? { id: symbol.id } : {}),
        properties: symbol.properties,
      };
      const layout = cachedLayout(mapTile, mapLayer, symbol, index, mapFeature);
      if (!layout) {
        yield;
        continue;
      }
      const content = layout.shaping?.text ?? "";
      const identityKey = layerIndex + "\u0000" + content;
      const repeatDistanceSquared = (layout.spacing / 2) ** 2;

      for (const { anchor: anchorPoint, first, end: stop } of layout.anchors) {
        if (layout.placement === "line" && layout.shaping) {
          const nearbyKey = tileIndex + "\u0000" + content;
          const nearby = lineAnchorsByText.get(nearbyKey) ?? [];
          if (
            nearby.some(
              (other) =>
                (other.x - anchorPoint.x) ** 2 +
                  (other.y - anchorPoint.y) ** 2 <
                repeatDistanceSquared,
            )
          )
            continue;
          nearby.push(anchorPoint);
          lineAnchorsByText.set(nearbyKey, nearby);
        }
        const tileFactor = VECTOR_TILE_EXTENT * 2 ** tileId.z;
        const identity = {
          worldX: (tileId.x * VECTOR_TILE_EXTENT + anchorPoint.x) / tileFactor,
          worldY: (tileId.y * VECTOR_TILE_EXTENT + anchorPoint.y) / tileFactor,
          z: tileId.z,
        };
        const nearbyLabels = visited.get(identityKey) ?? [];
        if (
          nearbyLabels.some(
            (other) =>
              other.tile !== tileIndex && matches(other.identity, identity),
          )
        ) {
          yield;
          continue;
        }
        const lookupKey = symbolKey(
          identityKey,
          identity,
          mapLayer.id +
            "|" +
            content +
            "|" +
            tileKey(tileId) +
            "|" +
            anchorPoint.x +
            "," +
            anchorPoint.y,
        );
        assignedKeys.add(lookupKey);
        const row = { ...identity, key: lookupKey };
        nearbyLabels.push({ identity: row, tile: tileIndex });
        visited.set(identityKey, nearbyLabels);
        const list = symbolIds.get(identityKey) ?? [];
        list.push(row);
        symbolIds.set(identityKey, list);

        const placed = layoutSymbol(
          mapTile,
          mapLayer,
          mapFeature,
          layout,
          anchorPoint,
          first,
          stop,
        );
        const before = previousSymbols.get(lookupKey);
        const labelFade = layout.shaping
          ? symbolFade(lookupKey, "text", placed.textVisible, placed.offscreen)
          : undefined;
        const spriteFade = layout.icon
          ? symbolFade(lookupKey, "icon", placed.iconVisible, placed.offscreen)
          : undefined;
        const placedSymbol: Mutable<PlacedSymbol> = {
          key: lookupKey,
          layer: layerIndex,
          tile: tileId,
          x: anchorPoint.x,
          y: anchorPoint.y,
        };
        const glyphQuadCount = placed.text?.quadCount ?? 0;
        if (labelFade) {
          if (placed.text)
            placedSymbol.text = {
              ...placed.text,
              firstQuad: emitQuads(placed.quads, 0, glyphQuadCount),
              fade: labelFade,
            };
          else if (before?.text && prior)
            placedSymbol.text = {
              ...before.text,
              firstQuad: emitQuads(
                prior.quads,
                before.text.firstQuad,
                before.text.quadCount,
              ),
              fade: labelFade,
            };
        }
        if (spriteFade) {
          if (placed.icon)
            placedSymbol.icon = {
              ...placed.icon,
              firstQuad: emitQuads(placed.quads, glyphQuadCount, 1),
              fade: spriteFade,
            };
          else if (before?.icon && prior)
            placedSymbol.icon = {
              ...before.icon,
              firstQuad: emitQuads(
                prior.quads,
                before.icon.firstQuad,
                before.icon.quadCount,
              ),
              fade: spriteFade,
            };
        }
        if (placedSymbol.text || placedSymbol.icon)
          mapSymbols.push(placedSymbol);
        yield;
      }
      // Even a fully culled cell must yield to the frame budget.
      yield;
    }
  }

  const priorSymbolIds = new Map<string, [string, SymbolIdentity]>();
  for (const [identityKey, list] of prior?.identities ?? [])
    for (const row of list) priorSymbolIds.set(row.key, [identityKey, row]);
  yield;
  for (const before of prior?.symbols ?? []) {
    if (assignedKeys.has(before.key)) continue;
    const out: Mutable<PlacedSymbol> = {
      key: before.key,
      layer: before.layer,
      tile: before.tile,
      x: before.x,
      y: before.y,
    };
    for (const category of ["text", "icon"] as const) {
      const piece = before[category];
      if (!piece) continue;
      const opacity = opacityAt(piece.fade, timestamp, DEFAULT_FADE_DURATION);
      if (opacity <= 0) continue;
      const retained = {
        ...piece,
        firstQuad: emitQuads(prior!.quads, piece.firstQuad, piece.quadCount),
        fade:
          piece.fade.to === 0
            ? piece.fade
            : { from: opacity, to: 0, start: timestamp },
      };
      if (category === "text") out.text = retained as PlacedText;
      else out.icon = retained as PlacedIcon;
    }
    if (out.text || out.icon) {
      mapSymbols.push(out);
      const match = priorSymbolIds.get(before.key);
      if (match) {
        const [identityKey, row] = match;
        const retained = symbolIds.get(identityKey) ?? [];
        retained.push(row);
        symbolIds.set(identityKey, retained);
      }
    }
    yield;
  }

  return {
    symbols: mapSymbols,
    quads: Float32Array.from(rectangles),
    neededGlyphs: [...required]
      .sort(([a], [second]) => (a < second ? -1 : a > second ? 1 : 0))
      .map(([fontFamily, intervals]) => ({
        fontStack: fontFamily,
        ranges: [...intervals].sort((a, b) => a - b),
      })),
    time: timestamp,
    identities: symbolIds,
  };
}

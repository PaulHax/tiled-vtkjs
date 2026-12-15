import type { Color } from "@maplibre/maplibre-gl-style-spec";
import type { CompiledLayer, CompiledStyle } from "./compileStyle";
import { MAX_DASH_LENGTHS } from "./support";

/** RGBA channels in [0, 1] with alpha applied. */
export type PremultipliedColor = readonly [number, number, number, number];

export type PaintValues = Readonly<{
  /** After layer opacity. */
  color: PremultipliedColor;
  /** Stroke width in CSS pixels. Outlines use 1, other fills use 0. */
  width: number;
  /** Up to four dash and gap lengths relative to stroke width. Solid when empty. */
  dash: readonly number[];
  dashTotal: number;
  /** CSS pixels to the right and down. */
  translate: readonly [number, number];
}>;

const ZERO_OFFSET = [0, 0] as const;

export const NO_FEATURE = { type: 0, properties: {} } as const;

export const layerVisibleAt = (
  mapLayer: CompiledLayer,
  zoomLevel: number,
): boolean => zoomLevel >= mapLayer.minzoom && zoomLevel < mapLayer.maxzoom;

const resolveValue = (
  mapLayer: CompiledLayer,
  fieldName: string,
  zoomLevel: number,
): unknown => {
  const expression = mapLayer.paint[fieldName];
  if (!expression)
    throw new Error(mapLayer.type + " lacks paint property " + fieldName);
  return expression.evaluate({ zoom: zoomLevel }, NO_FEATURE);
};

const applyOpacity = (
  shade: Color | undefined,
  alpha: number,
): PremultipliedColor =>
  shade
    ? [shade.r * alpha, shade.g * alpha, shade.b * alpha, shade.a * alpha]
    : [0, 0, 0, 0];

const dashes = (
  inputValue: unknown,
): { dash: readonly number[]; dashTotal: number } => {
  const lengths = Array.isArray(inputValue)
    ? inputValue
        .slice(0, MAX_DASH_LENGTHS)
        .map((spanLength) => Math.max(0, Number(spanLength) || 0))
    : [];
  if (!lengths.some((length, index) => index % 2 === 1 && length > 0))
    return { dash: [], dashTotal: 0 };
  return {
    dash: lengths,
    dashTotal: lengths.reduce((sum, length) => sum + length, 0),
  };
};

const fillOffset = (
  mapLayer: CompiledLayer,
  zoomLevel: number,
): readonly [number, number] => {
  const [x, y] = resolveValue(
    mapLayer,
    "fill-translate",
    zoomLevel,
  ) as number[];
  return [Number(x) || 0, Number(y) || 0];
};

export const evaluatePaint = (
  mapLayer: CompiledLayer,
  zoomLevel: number,
): PaintValues | undefined => {
  const { type } = mapLayer;
  if (type === "symbol" || !layerVisibleAt(mapLayer, zoomLevel))
    return undefined;
  const color = applyOpacity(
    resolveValue(mapLayer, type + "-color", zoomLevel) as Color,
    resolveValue(mapLayer, type + "-opacity", zoomLevel) as number,
  );
  if (!(color[3] > 0)) return undefined;
  if (type === "line") {
    const width = resolveValue(mapLayer, "line-width", zoomLevel) as number;
    if (width <= 0) return undefined;
    return {
      color,
      width,
      ...dashes(resolveValue(mapLayer, "line-dasharray", zoomLevel)),
      translate: ZERO_OFFSET,
    };
  }
  return {
    color,
    width: 0,
    dash: [],
    dashTotal: 0,
    translate: type === "fill" ? fillOffset(mapLayer, zoomLevel) : ZERO_OFFSET,
  };
};

/** Outlines inherit the fill unless styled separately. */
export const evaluateOutlinePaint = (
  mapLayer: CompiledLayer,
  zoomLevel: number,
): PaintValues | undefined => {
  if (mapLayer.type !== "fill" || !hasFillOutline(mapLayer)) return undefined;
  if (!layerVisibleAt(mapLayer, zoomLevel)) return undefined;
  if (resolveValue(mapLayer, "fill-antialias", zoomLevel) === false)
    return undefined;
  const color = applyOpacity(
    (resolveValue(mapLayer, "fill-outline-color", zoomLevel) ??
      resolveValue(mapLayer, "fill-color", zoomLevel)) as Color | undefined,
    resolveValue(mapLayer, "fill-opacity", zoomLevel) as number,
  );
  return color[3] > 0
    ? {
        color,
        width: 1,
        dash: [],
        dashTotal: 0,
        translate: fillOffset(mapLayer, zoomLevel),
      }
    : undefined;
};

export const hasFillOutline = (mapLayer: CompiledLayer): boolean => {
  const antialias = mapLayer.paint["fill-antialias"];
  return (
    mapLayer.type === "fill" &&
    !(
      antialias?.kind === "constant" &&
      antialias.evaluate({ zoom: 0 }) === false
    )
  );
};

export const clearColor = (
  mapStyle: Pick<CompiledStyle, "layers">,
  zoomLevel: number,
): PremultipliedColor => {
  const first = mapStyle.layers[0];
  return (
    (first?.type === "background" &&
      evaluatePaint(first, zoomLevel)?.color) || [0, 0, 0, 0]
  );
};

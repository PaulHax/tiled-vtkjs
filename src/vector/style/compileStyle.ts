// MapLibre reads GeoJSON types from global scope.
/// <reference types="geojson" preserve="true" />
import {
  derefLayers,
  featureFilter,
  groupByLayout,
  isExpression,
  latest,
  normalizePropertyExpression,
  type LayerSpecification,
  type StylePropertyExpression,
  type StylePropertySpecification,
  type StyleSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { Attribution } from "../../core/attribution";
import type { GeodeticRectangle } from "../../core/webMercator";
import type { GeometryType, VectorValue } from "../mvt/vectorTile";
import {
  DATA_DRIVEN_LAYER_TYPES,
  FEATURE_EVALUATED_PROPERTIES,
  MAX_DASH_LENGTHS,
  SUPPORTED_PROPERTIES,
  UNSUPPORTED_ROOT_KEYS,
  isSupportedLayerType,
  unsupportedOperators,
  type SupportedLayerType,
  type UnsupportedFeature,
} from "./support";

export type { StylePropertyExpression, StyleSpecification };

export type FilterFeature = Readonly<{
  type: GeometryType;
  id?: number;
  properties: Readonly<Record<string, VectorValue>>;
}>;

export type CompiledLayer = Readonly<{
  id: string;
  type: SupportedLayerType;
  /** Position in the source document. */
  styleIndex: number;
  source?: string;
  sourceLayer?: string;
  /** First visible zoom. */
  minzoom: number;
  /** First hidden zoom. */
  maxzoom: number;
  /** First layer in this geometry group. */
  geometryLayer: number;
  filter: (zoomLevel: number, mapFeature: FilterFeature) => boolean;
  /** Compiled paint expressions, including defaults. */
  paint: Readonly<Record<string, StylePropertyExpression>>;
  /** Compiled layout expressions, including defaults. */
  layout: Readonly<Record<string, StylePropertyExpression>>;
  /** Dynamic property names require all keys. */
  referencedProperties: readonly string[] | "all";
  /** Resolve placeholders in text-field and icon-image, including legacy zoom functions. */
  tokens: readonly string[];
}>;

/** Unknown keys contribute no text. */
export const resolveTokens = (
  attributes: Readonly<Record<string, VectorValue>>,
  content: string,
): string =>
  content.replace(/{([^{}]+)}/g, (_, fieldName: string) =>
    Object.hasOwn(attributes, fieldName) ? String(attributes[fieldName]) : "",
  );

export type ResolvedVectorSource = Readonly<{
  /** Validated absolute templates with {z}, {x} and {y}. */
  tiles: readonly string[];
  minzoom: number;
  maxzoom: number;
  scheme: "xyz" | "tms";
  bounds?: GeodeticRectangle;
  attribution: readonly Attribution[];
}>;

export type CompiledStyle = Readonly<{
  /** Identifies one load in worker caches. */
  revision: number;
  layers: readonly CompiledLayer[];
  sources: Readonly<Record<string, ResolvedVectorSource>>;
  glyphs?: string;
  /** Base URL without the pixel ratio or file extension. */
  sprite?: string;
  attributions: readonly Attribution[];
  unsupported: readonly UnsupportedFeature[];
  /** Workers compile this resolved copy of the validated style. */
  document: StyleSpecification;
}>;

type LayerSet = {
  readonly layers: readonly CompiledLayer[];
  readonly unsupported: readonly UnsupportedFeature[];
};

type PropertyType = "paint" | "layout";

const styleSpec = (
  type: SupportedLayerType,
  kind: PropertyType,
): Readonly<Record<string, StylePropertySpecification>> =>
  (
    latest as unknown as Record<
      string,
      Record<string, StylePropertySpecification>
    >
  )[kind + "_" + type]!;

const findReferences = (
  inputValue: unknown,
  fieldNames: Set<string>,
  tokens: boolean,
): boolean => {
  if (typeof inputValue === "string") {
    if (tokens)
      for (const match of inputValue.matchAll(/{([^{}]+)}/g))
        fieldNames.add(match[1]!);
    return true;
  }
  if (Array.isArray(inputValue)) {
    const [operator] = inputValue;
    if (operator === "literal") return true;
    if (operator === "properties") return false;
    if (operator === "get" || operator === "has") {
      if (inputValue.length === 3)
        return (
          findReferences(inputValue[1], fieldNames, false) &&
          findReferences(inputValue[2], fieldNames, false)
        );
      if (typeof inputValue[1] !== "string") return false;
      fieldNames.add(inputValue[1]);
      return true;
    }
    return inputValue.every((item, itemIndex) =>
      operator === "match" &&
      itemIndex >= 2 &&
      itemIndex % 2 === 0 &&
      itemIndex < inputValue.length - 1
        ? true
        : findReferences(item, fieldNames, false),
    );
  }
  if (inputValue !== null && typeof inputValue === "object") {
    const row = inputValue as Record<string, unknown>;
    if (typeof row.property === "string") fieldNames.add(row.property);
    if (tokens && Array.isArray(row.stops))
      for (const stop of row.stops as unknown[])
        if (Array.isArray(stop)) findReferences(stop[1], fieldNames, true);
  }
  return true;
};

const TOKEN_FIELDS = new Set(["text-field", "icon-image"]);

const propertyNames = (
  mapLayer: LayerSpecification,
): readonly string[] | "all" => {
  const fieldNames = new Set<string>();
  const propertyGroups = [
    (mapLayer as { paint?: Record<string, unknown> }).paint ?? {},
    (mapLayer as { layout?: Record<string, unknown> }).layout ?? {},
  ];
  for (const group of propertyGroups)
    for (const [fieldName, inputValue] of Object.entries(group))
      if (!findReferences(inputValue, fieldNames, TOKEN_FIELDS.has(fieldName)))
        return "all";
  return [...fieldNames].sort();
};

const tokenFields = (
  mapLayer: LayerSpecification,
  layoutSpec: Readonly<Record<string, StylePropertyExpression>>,
): string[] => {
  const authored =
    (mapLayer as { layout?: Record<string, unknown> }).layout ?? {};
  return [...TOKEN_FIELDS].filter((fieldName) => {
    const inputValue = authored[fieldName];
    const kind = layoutSpec[fieldName]?.kind;
    return (
      inputValue !== undefined &&
      !isExpression(inputValue) &&
      (kind === "constant" || kind === "camera")
    );
  });
};

const isStyleFeature = (styleExpression: StylePropertyExpression) =>
  styleExpression.kind === "source" || styleExpression.kind === "composite";

const compileFields = (
  mapLayer: LayerSpecification,
  type: SupportedLayerType,
  kind: PropertyType,
  filePath: string,
  unsupportedFeatures: UnsupportedFeature[],
): Record<string, StylePropertyExpression> => {
  const definitions = styleSpec(type, kind);
  const authored = ((mapLayer as Record<string, unknown>)[kind] ??
    {}) as Record<string, unknown>;
  const supported = SUPPORTED_PROPERTIES[type][kind];
  const compiledLayers: Record<string, StylePropertyExpression> = {};
  for (const [fieldName, definition] of Object.entries(definitions)) {
    const inputValue = Object.hasOwn(authored, fieldName)
      ? authored[fieldName]
      : undefined;
    const at = filePath + "." + kind + "." + fieldName;
    const styleExpression = normalizePropertyExpression(
      (inputValue ?? definition.default) as never,
      at,
      definition,
    );
    compiledLayers[fieldName] = styleExpression;
    if (inputValue === undefined) continue;
    if (!supported.includes(fieldName)) {
      if (JSON.stringify(inputValue) !== JSON.stringify(definition.default))
        unsupportedFeatures.push({
          path: at,
          reason: "cannot render property " + fieldName,
        });
      continue;
    }
    unsupportedFeatures.push(...unsupportedOperators(inputValue, at));
    if (
      isStyleFeature(styleExpression) &&
      !DATA_DRIVEN_LAYER_TYPES.includes(type) &&
      !FEATURE_EVALUATED_PROPERTIES.includes(fieldName)
    )
      unsupportedFeatures.push({
        path: at,
        reason:
          "per-feature " + fieldName + " evaluates against an empty feature",
      });
    if (
      fieldName === "line-dasharray" &&
      Array.isArray(inputValue) &&
      inputValue.length > MAX_DASH_LENGTHS &&
      typeof inputValue[0] === "number"
    )
      unsupportedFeatures.push({
        path: at,
        reason: "dash patterns stop after " + MAX_DASH_LENGTHS + " lengths",
      });
  }
  for (const fieldName of Object.keys(authored))
    if (!Object.hasOwn(definitions, fieldName))
      unsupportedFeatures.push({
        path: filePath + "." + kind + "." + fieldName,
        reason: fieldName + " does not apply to " + type + " " + kind,
      });
  return compiledLayers;
};

/** Vector tiles may use relative paths or HTTP(S). */
const drawableSources = (mapStyle: StyleSpecification): Set<string> => {
  const fieldNames = new Set<string>();
  for (const [fieldName, inputSource] of Object.entries(
    mapStyle.sources ?? {},
  )) {
    if (inputSource.type !== "vector") continue;
    const resourceUrls = [
      ...("url" in inputSource && inputSource.url !== undefined
        ? [inputSource.url]
        : []),
      ...("tiles" in inputSource && inputSource.tiles ? inputSource.tiles : []),
    ];
    if (
      resourceUrls.length > 0 &&
      resourceUrls.every(
        (href) => !/^[a-z][a-z0-9+.-]*:/i.test(href) || /^https?:/i.test(href),
      )
    )
      fieldNames.add(fieldName);
  }
  return fieldNames;
};

export const compileStyleLayers = (mapStyle: StyleSpecification): LayerSet => {
  const unsupportedFeatures: UnsupportedFeature[] = [];
  for (const lookupKey of Object.keys(mapStyle))
    if (Object.hasOwn(UNSUPPORTED_ROOT_KEYS, lookupKey))
      unsupportedFeatures.push({
        path: lookupKey,
        reason: UNSUPPORTED_ROOT_KEYS[lookupKey]!,
      });
  if (Array.isArray(mapStyle.sprite))
    unsupportedFeatures.push({
      path: "sprite",
      reason: "only one sprite sheet is allowed",
    });
  const sources = drawableSources(mapStyle);
  for (const [fieldName, inputSource] of Object.entries(
    mapStyle.sources ?? {},
  )) {
    if (sources.has(fieldName)) continue;
    const used = mapStyle.layers.some(
      (mapLayer) => "source" in mapLayer && mapLayer.source === fieldName,
    );
    if (used)
      unsupportedFeatures.push({
        path: "sources." + fieldName,
        reason:
          inputSource.type === "vector"
            ? "use HTTP(S) for vector sources"
            : "cannot load source type " + inputSource.type,
      });
  }

  const visibleLayers: {
    spec: LayerSpecification;
    index: number;
    type: SupportedLayerType;
  }[] = [];
  mapStyle.layers.forEach((definition, layerIndex) => {
    const filePath = "layers[" + layerIndex + "]";
    if (!isSupportedLayerType(definition.type)) {
      unsupportedFeatures.push({
        path: filePath,
        reason: "cannot draw layer type " + definition.type,
      });
      return;
    }
    if ("source" in definition && !sources.has(definition.source)) return;
    const visibility = definition.layout?.visibility;
    if (visibility === "none") return;
    visibleLayers.push({
      spec: definition,
      index: layerIndex,
      type: definition.type,
    });
  });

  const geometryLayer = new Map(
    visibleLayers.map(({ spec }, index) => [spec, index]),
  );
  for (const geometryGroup of groupByLayout(
    visibleLayers.map(({ spec }) => spec),
  )) {
    const first = geometryLayer.get(geometryGroup[0]!)!;
    for (const spec of geometryGroup) geometryLayer.set(spec, first);
  }

  const layers = visibleLayers.map(({ spec, index, type }): CompiledLayer => {
    const filePath = "layers[" + index + "]";
    const layerVisibility = spec.layout?.visibility;
    if (layerVisibility !== undefined && layerVisibility !== "visible")
      unsupportedFeatures.push({
        path: filePath + ".layout.visibility",
        reason: "use a fixed visibility value",
      });
    const filterExpression = "filter" in spec ? spec.filter : undefined;
    if (filterExpression !== undefined)
      unsupportedFeatures.push(
        ...unsupportedOperators(filterExpression, filePath + ".filter"),
      );
    const matchesFilter = featureFilter(
      filterExpression,
      filePath + ".filter",
    ).filter;
    const paintSpec = compileFields(
      spec,
      type,
      "paint",
      filePath,
      unsupportedFeatures,
    );
    const layoutSpec = compileFields(
      spec,
      type,
      "layout",
      filePath,
      unsupportedFeatures,
    );
    const inputSource = "source" in spec ? spec.source : undefined;
    const sourceLayerName =
      "source-layer" in spec ? spec["source-layer"] : undefined;
    return {
      id: spec.id,
      type,
      styleIndex: index,
      ...(inputSource !== undefined ? { source: inputSource } : {}),
      ...(sourceLayerName !== undefined
        ? { sourceLayer: sourceLayerName }
        : {}),
      minzoom: spec.minzoom ?? 0,
      maxzoom: spec.maxzoom ?? 24,
      geometryLayer: geometryLayer.get(spec)!,
      filter: (zoom, feature) => matchesFilter({ zoom }, feature),
      paint: paintSpec,
      layout: layoutSpec,
      referencedProperties: propertyNames(spec),
      tokens: tokenFields(spec, layoutSpec),
    };
  });
  return { layers, unsupported: unsupportedFeatures };
};

export const dereferencedStyle = (
  mapStyle: StyleSpecification,
): StyleSpecification => ({
  ...mapStyle,
  layers: derefLayers(mapStyle.layers as never),
});

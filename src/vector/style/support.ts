/** Features beyond these limits appear in the support report. */

export type UnsupportedFeature = {
  /** For example, layers[12].paint.line-pattern. */
  readonly path: string;
  readonly reason: string;
};

export type SupportedLayerType = "background" | "fill" | "line" | "symbol";

export const SUPPORTED_LAYER_TYPES: readonly SupportedLayerType[] = [
  "background",
  "fill",
  "line",
  "symbol",
];

type SupportedProperties = {
  readonly paint: readonly string[];
  readonly layout: readonly string[];
};

export const SUPPORTED_PROPERTIES: Readonly<
  Record<SupportedLayerType, SupportedProperties>
> = {
  background: {
    paint: ["background-color", "background-opacity"],
    layout: ["visibility"],
  },
  fill: {
    paint: [
      "fill-color",
      "fill-opacity",
      "fill-antialias",
      "fill-outline-color",
      "fill-translate",
    ],
    layout: ["visibility"],
  },
  line: {
    paint: ["line-color", "line-width", "line-opacity", "line-dasharray"],
    layout: [
      "line-cap",
      "line-join",
      "line-miter-limit",
      "line-round-limit",
      "visibility",
    ],
  },
  symbol: {
    paint: [
      "text-color",
      "text-halo-color",
      "text-halo-width",
      "text-halo-blur",
      "icon-color",
      "icon-halo-color",
      "icon-halo-width",
      "icon-halo-blur",
    ],
    layout: [
      "symbol-placement",
      "symbol-spacing",
      "symbol-sort-key",
      "icon-image",
      "icon-size",
      "icon-anchor",
      "icon-offset",
      "icon-padding",
      "icon-allow-overlap",
      "icon-ignore-placement",
      "icon-optional",
      "icon-rotation-alignment",
      "text-field",
      "text-font",
      "text-size",
      "text-max-width",
      "text-max-angle",
      "text-letter-spacing",
      "text-line-height",
      "text-justify",
      "text-rotation-alignment",
      "text-anchor",
      "text-offset",
      "text-transform",
      "text-padding",
      "text-optional",
      "text-allow-overlap",
      "text-ignore-placement",
      "text-keep-upright",
      "visibility",
    ],
  },
};

/** Layers that evaluate each feature. */
export const DATA_DRIVEN_LAYER_TYPES: readonly SupportedLayerType[] = [
  "symbol",
];

/** Properties with per-feature evaluation on remaining layers. */
export const FEATURE_EVALUATED_PROPERTIES: readonly string[] = ["line-join"];

/** Layout uses the source tile zoom. */
export const DATA_TILE_LAYOUT_PROPERTIES: readonly string[] = [
  "line-cap",
  "line-join",
  "line-miter-limit",
  "line-round-limit",
  "text-field",
  "text-font",
  "text-transform",
  "symbol-sort-key",
];

export const MAX_DASH_LENGTHS = 4;

const UNSUPPORTED_EXPRESSIONS: Readonly<Record<string, string>> = {
  "feature-state": "tiles lack feature state",
  "global-state": "tiles lack global state",
  within: "tiles cannot evaluate within",
  distance: "tiles cannot evaluate distance",
  "is-supported-script": "tiles cannot evaluate is-supported-script",
  accumulated: "tiles cannot evaluate accumulated",
  "line-progress": "unsupported line progress",
  "heatmap-density": "unsupported heatmap density",
  elevation: "tiles cannot evaluate elevation",
  pitch: "tiles lack camera pitch",
  "distance-from-center": "tiles lack camera distance",
  format: "use plain text",
  image: "tiles cannot evaluate image",
};

export const UNSUPPORTED_ROOT_KEYS: Readonly<Record<string, string>> = {
  light: "scene settings override lighting",
  sky: "scene settings override sky",
  terrain: "scene settings override terrain",
  projection: "scene settings override projection",
  transition: "tiles omit paint transitions",
  state: "tiles lack global state",
  "font-faces": "use glyph ranges for fonts",
};

const expressionPaths = (
  inputValue: unknown,
  filePath: string,
  issues: UnsupportedFeature[],
): void => {
  if (!Array.isArray(inputValue) || inputValue.length === 0) return;
  const [operator] = inputValue;
  if (operator === "literal") return;
  if (
    typeof operator === "string" &&
    Object.hasOwn(UNSUPPORTED_EXPRESSIONS, operator)
  )
    issues.push({ path: filePath, reason: UNSUPPORTED_EXPRESSIONS[operator]! });
  if (operator === "match") {
    // Match labels never contain expressions.
    expressionPaths(inputValue[1], filePath, issues);
    for (let itemIndex = 3; itemIndex < inputValue.length; itemIndex += 2)
      expressionPaths(inputValue[itemIndex], filePath, issues);
    expressionPaths(inputValue.at(-1), filePath, issues);
    return;
  }
  for (const item of inputValue) expressionPaths(item, filePath, issues);
};

export const unsupportedOperators = (
  inputValue: unknown,
  filePath: string,
): UnsupportedFeature[] => {
  const issues: UnsupportedFeature[] = [];
  expressionPaths(inputValue, filePath, issues);
  return issues;
};

export const isSupportedLayerType = (
  kind: string,
): kind is SupportedLayerType =>
  (SUPPORTED_LAYER_TYPES as readonly string[]).includes(kind);

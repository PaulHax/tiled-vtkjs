// MapLibre reads GeoJSON types from global scope.
/// <reference types="geojson" preserve="true" />
import {
  validateStyleMin,
  type SourceSpecification,
  type StyleSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import {
  requestPolicyChecks,
  ruledRequest,
  type RequestRules,
  type RequestTransportInit,
} from "../../core/stream/requestPolicy";
import type { GeodeticRectangle } from "../../core/webMercator";
import { attributionsOf, uniqueAttributions } from "./attribution";
import {
  compileStyleLayers,
  dereferencedStyle,
  type CompiledStyle,
  type ResolvedVectorSource,
} from "./compileStyle";
import {
  DATA_TILE_LAYOUT_PROPERTIES,
  type UnsupportedFeature,
} from "./support";

export type StyleRequestOptions = {
  /**
   * Extend the origin allowlist. A remote style trusts its own origin. An inline style
   * trusts the origins it names.
   */
  readonly allowedOrigins?: readonly string[];
  /** Credentials apply only to the exact origin. */
  readonly requestRules?: RequestRules;
};

export type LoadStyleOptions = StyleRequestOptions & {
  readonly signal?: AbortSignal;
};

export type VectorRequestPolicy = {
  readonly allowedOrigins: readonly string[];
  readonly requestRules: RequestRules;
};

export type LoadedStyle = CompiledStyle & {
  readonly requestPolicy: VectorRequestPolicy;
};

type StyleFailure =
  | "url"
  | "origin"
  | "rules"
  | "network"
  | "response"
  | "document"
  | "validation";

export class VectorStyleError extends Error {
  constructor(
    readonly kind: StyleFailure,
    readonly path: string,
    detail: string,
    readonly status?: number,
  ) {
    super(path + ": " + detail);
    this.name = "VectorStyleError";
  }
}

const {
  httpUrl: parseHttpUrl,
  canonicalOrigin,
  authorizeOrigin: checkOrigin,
  ruleSnapshot: copyRules,
} = requestPolicyChecks(
  (kind, filePath, detail) => new VectorStyleError(kind, filePath, detail),
);

/** Check the origin before attaching credentials. */
export const vectorRequest = (
  policy: VectorRequestPolicy,
  resourceUrl: string,
  abortSignal?: AbortSignal,
): { readonly url: string; readonly init: RequestTransportInit } => {
  const parsedData = parseHttpUrl(resourceUrl, "request");
  checkOrigin(policy.allowedOrigins, parsedData, "request");
  return ruledRequest(
    policy.requestRules,
    parsedData,
    "no-referrer",
    abortSignal,
  );
};

const requestVectorAsset = async (
  policy: VectorRequestPolicy,
  resourceUrl: string,
  filePath: string,
  abortSignal?: AbortSignal,
): Promise<Response> => {
  const pendingRequest = vectorRequest(policy, resourceUrl, abortSignal);
  abortSignal?.throwIfAborted();
  let reply: Response;
  try {
    reply = await fetch(pendingRequest.url, pendingRequest.init);
  } catch {
    abortSignal?.throwIfAborted();
    throw new VectorStyleError("network", filePath, "could not fetch resource");
  }
  if (!reply.ok) {
    void reply.body?.cancel().catch(() => {});
    throw new VectorStyleError(
      "response",
      filePath,
      "HTTP " + reply.status,
      reply.status,
    );
  }
  return reply;
};

const requestJson = async (
  policy: VectorRequestPolicy,
  resourceUrl: string,
  filePath: string,
  abortSignal?: AbortSignal,
): Promise<unknown> => {
  const reply = await requestVectorAsset(
    policy,
    resourceUrl,
    filePath,
    abortSignal,
  );
  let content: string;
  try {
    content = await reply.text();
  } catch {
    abortSignal?.throwIfAborted();
    throw new VectorStyleError("network", filePath, "could not fetch resource");
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new VectorStyleError("document", filePath, "cannot parse JSON");
  }
};

/** Keep template braces intact when resolving relative paths. */
const templateHref = (resourceUrl: URL): string =>
  resourceUrl.href.replace(/%7B([A-Za-z0-9_-]+)%7D/g, "{$1}");

const isZoomExpression = (value: unknown) =>
  Array.isArray(value) && value.length === 1 && value[0] === "zoom";

const filterChangesAbove = (filter: unknown, zoomLevel: number): boolean => {
  if (!Array.isArray(filter)) return false;
  const [op] = filter;
  if (isZoomExpression(filter)) return true;
  if (op === "literal") return false;
  if (
    (op === "step" && isZoomExpression(filter[1])) ||
    (op === "interpolate" && isZoomExpression(filter[2]))
  ) {
    const start = op === "step" ? 2 : 3;
    for (let i = start; i < filter.length; i++) {
      const value = filter[i];
      if (i % 2 === 1 && typeof value === "number" && value > zoomLevel)
        return true;
      if (filterChangesAbove(value, zoomLevel)) return true;
    }
    return false;
  }
  if (
    typeof op === "string" &&
    ["==", "!=", "<", "<=", ">", ">="].includes(op) &&
    filter.length === 3 &&
    (isZoomExpression(filter[1]) || isZoomExpression(filter[2]))
  ) {
    const inputValue = isZoomExpression(filter[1]) ? filter[2] : filter[1];
    if (typeof inputValue !== "number") return true;
    // Probe either side of each zoom boundary.
    const changesAtBoundary =
      op === "==" ||
      op === "!=" ||
      (isZoomExpression(filter[1])
        ? op === "<=" || op === ">"
        : op === ">=" || op === "<");
    return changesAtBoundary ? inputValue >= zoomLevel : inputValue > zoomLevel;
  }
  return filter.some((value) => filterChangesAbove(value, zoomLevel));
};

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const zoomField = (
  value: unknown,
  fallback: number,
  filePath: string,
): number => {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 30
  )
    throw new VectorStyleError(
      "document",
      filePath,
      "zoom outside valid range",
    );
  return value;
};

const RADIANS_PER_DEGREE = Math.PI / 180;

const readBounds = (
  inputValue: unknown,
  filePath: string,
): GeodeticRectangle | undefined => {
  if (inputValue === undefined) return undefined;
  if (
    !Array.isArray(inputValue) ||
    inputValue.length !== 4 ||
    !inputValue.every(
      (item) => typeof item === "number" && Number.isFinite(item),
    )
  )
    throw new VectorStyleError(
      "document",
      filePath,
      "provide bounds in [west, south, east, north] order",
    );
  const [west, south, east, north] = inputValue as number[];
  return {
    west: west! * RADIANS_PER_DEGREE,
    south: south! * RADIANS_PER_DEGREE,
    east: east! * RADIANS_PER_DEGREE,
    north: north! * RADIANS_PER_DEGREE,
  };
};

type SourceProperties = Readonly<{
  tiles?: unknown;
  minzoom?: unknown;
  maxzoom?: unknown;
  scheme?: unknown;
  bounds?: unknown;
  attribution?: unknown;
}>;

const loadSource = (
  merged: SourceProperties,
  tileBase: URL | undefined,
  filePath: string,
  attributionValues: readonly unknown[],
): { source: ResolvedVectorSource; tiles: URL[] } => {
  const { tiles: tileSet } = merged;
  if (
    !Array.isArray(tileSet) ||
    tileSet.length === 0 ||
    !tileSet.every((mapTile) => typeof mapTile === "string")
  )
    throw new VectorStyleError(
      "document",
      filePath + ".tiles",
      "provide tile URL templates",
    );
  const urls = (tileSet as string[]).map((mapTile) =>
    parseHttpUrl(mapTile, filePath + ".tiles", tileBase),
  );
  const tileScheme = merged.scheme ?? "xyz";
  if (tileScheme !== "xyz" && tileScheme !== "tms")
    throw new VectorStyleError(
      "document",
      filePath + ".scheme",
      "choose xyz or tms",
    );
  const extent = readBounds(merged.bounds, filePath + ".bounds");
  return {
    tiles: urls,
    source: {
      tiles: urls.map(templateHref),
      minzoom: zoomField(merged.minzoom, 0, filePath + ".minzoom"),
      maxzoom: zoomField(merged.maxzoom, 22, filePath + ".maxzoom"),
      scheme: tileScheme,
      ...(extent ? { bounds: extent } : {}),
      attribution: attributionsOf(attributionValues),
    },
  };
};

const deniedOriginsError = (origins: Iterable<string>): VectorStyleError =>
  new VectorStyleError(
    "origin",
    "allowedOrigins",
    "denied origins: " + [...new Set(origins)].sort().join(", "),
  );

let versions = 0;

/**
 * Compile a validated style and load TileJSON for referenced sources. Requests require
 * approved origins and disallow redirects and ambient credentials. Abort reasons pass
 * through unchanged.
 */
export const loadStyle = async (
  sourceData: string | StyleSpecification,
  settings: LoadStyleOptions = {},
): Promise<LoadedStyle> => {
  const { signal: abortSignal } = settings;
  abortSignal?.throwIfAborted();
  const sourceLocation = globalThis.location?.href;
  const listedOrigins = (settings.allowedOrigins ?? []).map((origin) =>
    canonicalOrigin(origin, "allowedOrigins"),
  );
  let baseValue: URL | undefined;
  let doc: unknown;
  let trustedOrigins: string[];
  const fromUrl = typeof sourceData === "string";
  if (fromUrl) {
    baseValue = parseHttpUrl(
      sourceData,
      "style",
      sourceLocation ? new URL(sourceLocation) : undefined,
    );
    trustedOrigins = [...new Set([baseValue.origin, ...listedOrigins])];
    const policy = {
      allowedOrigins: trustedOrigins,
      requestRules: copyRules(settings.requestRules ?? {}, trustedOrigins),
    };
    doc = await requestJson(policy, baseValue.href, "style", abortSignal);
  } else {
    baseValue = sourceLocation ? new URL(sourceLocation) : undefined;
    doc = sourceData;
    trustedOrigins = listedOrigins;
  }
  if (!isObjectRecord(doc))
    throw new VectorStyleError("document", "style", "style must be an object");
  const failures = validateStyleMin(doc as StyleSpecification).filter(
    (cause) => (cause as { severity?: string }).severity !== "warning",
  );
  if (failures.length > 0)
    throw new VectorStyleError(
      "validation",
      "style",
      failures
        .slice(0, 3)
        .map((cause) => cause.message)
        .join("; "),
    );
  const mapStyle = dereferencedStyle(doc as StyleSpecification);
  const { layers: mapLayers, unsupported } = compileStyleLayers(mapStyle);
  const warnings: UnsupportedFeature[] = [...unsupported];

  const used = [
    ...new Set(
      mapLayers.flatMap((mapLayer) =>
        mapLayer.source ? [mapLayer.source] : [],
      ),
    ),
  ];
  const sourceSpecs = mapStyle.sources as Record<
    string,
    SourceSpecification & SourceProperties & { url?: string }
  >;
  const namedOrigins = new Set<string>();
  const metadataUrls = new Map<string, URL>();
  for (const fieldName of used) {
    const definition = sourceSpecs[fieldName]!;
    const filePath = "sources." + fieldName;
    if (typeof definition.url === "string") {
      const url = parseHttpUrl(definition.url, filePath + ".url", baseValue);
      metadataUrls.set(fieldName, url);
      namedOrigins.add(url.origin);
    }
    if (Array.isArray(definition.tiles))
      for (const mapTile of definition.tiles)
        namedOrigins.add(
          parseHttpUrl(mapTile, filePath + ".tiles", baseValue).origin,
        );
  }
  const fontGlyphs =
    typeof mapStyle.glyphs === "string"
      ? parseHttpUrl(mapStyle.glyphs, "glyphs", baseValue)
      : undefined;
  const spriteImage =
    typeof mapStyle.sprite === "string"
      ? parseHttpUrl(mapStyle.sprite, "sprite", baseValue)
      : undefined;
  if (fontGlyphs) namedOrigins.add(fontGlyphs.origin);
  if (spriteImage) namedOrigins.add(spriteImage.origin);

  if (fromUrl) {
    const missing = [...namedOrigins].filter(
      (origin) => !trustedOrigins.includes(origin),
    );
    if (missing.length > 0) throw deniedOriginsError(missing);
  } else {
    trustedOrigins = [...new Set([...trustedOrigins, ...namedOrigins])];
  }
  const policy: VectorRequestPolicy = Object.freeze({
    allowedOrigins: Object.freeze([...trustedOrigins]),
    requestRules: copyRules(settings.requestRules ?? {}, trustedOrigins),
  });

  const sourceMetadata = new Map(
    await Promise.all(
      [...metadataUrls].map(
        async ([fieldName, url]) =>
          [
            fieldName,
            await requestJson(
              policy,
              url.href,
              "sources." + fieldName + ".url",
              abortSignal,
            ),
          ] as const,
      ),
    ),
  );
  const sources: Record<string, ResolvedVectorSource> = Object.create(null);
  const tileTemplates: URL[] = [];
  for (const fieldName of used) {
    const definition = sourceSpecs[fieldName]!;
    const filePath = "sources." + fieldName;
    const fetched = sourceMetadata.get(fieldName);
    if (fetched !== undefined && !isObjectRecord(fetched))
      throw new VectorStyleError(
        "document",
        filePath + ".url",
        "TileJSON must be an object",
      );
    const own = Object.fromEntries(
      Object.entries(definition).filter(([, value]) => value !== undefined),
    );
    const merged: SourceProperties = { ...fetched, ...own };
    const resolvedSource = loadSource(
      merged,
      definition.tiles ? baseValue : (metadataUrls.get(fieldName) ?? baseValue),
      filePath,
      [definition.attribution, fetched?.attribution],
    );
    sources[fieldName] = resolvedSource.source;
    tileTemplates.push(...resolvedSource.tiles);
  }
  const deniedOrigins = tileTemplates
    .map((resourceUrl) => resourceUrl.origin)
    .filter((baseOrigin) => !policy.allowedOrigins.includes(baseOrigin));
  if (deniedOrigins.length > 0) throw deniedOriginsError(deniedOrigins);

  for (const mapLayer of mapLayers) {
    const maxzoom = mapLayer.source
      ? sources[mapLayer.source]?.maxzoom
      : undefined;
    if (maxzoom === undefined) continue;
    const filter = (
      mapStyle.layers[mapLayer.styleIndex] as { filter?: unknown }
    ).filter;
    if (mapLayer.maxzoom > maxzoom && filterChangesAbove(filter, maxzoom))
      warnings.push({
        path: "layers[" + mapLayer.styleIndex + "].filter",
        reason: "filter stops changing at maximum source zoom",
      });
    for (const fieldName of DATA_TILE_LAYOUT_PROPERTIES) {
      const expression = mapLayer.layout[fieldName];
      if (
        expression &&
        "zoomStops" in expression &&
        expression.zoomStops.some((stop) => stop > maxzoom)
      )
        warnings.push({
          path: "layers[" + mapLayer.styleIndex + "].layout." + fieldName,
          reason: fieldName + " stops changing at maximum source zoom",
        });
    }
  }

  const sourceCredits = uniqueAttributions(
    used.flatMap((fieldName) => sources[fieldName]!.attribution),
  );

  return {
    revision: ++versions,
    layers: mapLayers,
    sources,
    ...(fontGlyphs ? { glyphs: templateHref(fontGlyphs) } : {}),
    ...(spriteImage ? { sprite: templateHref(spriteImage) } : {}),
    attributions: sourceCredits,
    unsupported: warnings,
    document: mapStyle,
    requestPolicy: policy,
  };
};

export type StyleInspection = Readonly<{
  layers: readonly {
    readonly id: string;
    readonly type: string;
    readonly source?: string;
    readonly sourceLayer?: string;
  }[];
  sources: Readonly<Record<string, ResolvedVectorSource>>;
  /** Symbol fonts in sorted order. */
  fonts: readonly string[];
  unsupported: readonly UnsupportedFeature[];
}>;

const FALLBACK_FONTS = ["Open Sans Regular", "Arial Unicode MS Regular"];

const findFonts = (
  inputValue: unknown,
  fontStacks: Set<string>,
  constant: boolean,
): void => {
  if (Array.isArray(inputValue)) {
    if (inputValue[0] === "literal") {
      findFonts(inputValue[1], fontStacks, true);
      return;
    }
    if (constant && inputValue.every((item) => typeof item === "string")) {
      for (const font of inputValue) fontStacks.add(font);
      return;
    }
    for (const item of inputValue) findFonts(item, fontStacks, false);
  } else if (isObjectRecord(inputValue) && Array.isArray(inputValue.stops)) {
    for (const stop of inputValue.stops)
      if (Array.isArray(stop)) findFonts(stop[1], fontStacks, true);
  }
};

/** Report style dependencies and unsupported features without a scene. */
export const inspectStyle = async (
  sourceData: string | StyleSpecification,
  settings: LoadStyleOptions = {},
): Promise<StyleInspection> => {
  const loaded = await loadStyle(sourceData, settings);
  const fontStacks = new Set<string>();
  for (const mapLayer of loaded.document.layers) {
    if (mapLayer.type !== "symbol") continue;
    const layoutSpec = mapLayer.layout ?? {};
    if (layoutSpec["text-font"] !== undefined)
      findFonts(layoutSpec["text-font"], fontStacks, true);
    else if (layoutSpec["text-field"] !== undefined)
      for (const font of FALLBACK_FONTS) fontStacks.add(font);
  }
  return {
    layers: loaded.document.layers.map((mapLayer) => ({
      id: mapLayer.id,
      type: mapLayer.type,
      ...("source" in mapLayer && mapLayer.source !== undefined
        ? { source: mapLayer.source }
        : {}),
      ...("source-layer" in mapLayer && mapLayer["source-layer"] !== undefined
        ? { sourceLayer: mapLayer["source-layer"] }
        : {}),
    })),
    sources: loaded.sources,
    fonts: [...fontStacks].sort(),
    unsupported: loaded.unsupported,
  };
};

import {
  GeometryType,
  VECTOR_TILE_EXTENT,
  type VectorTileLayer,
  type VectorValue,
} from "../mvt/vectorTile";
import { classifyRings, clipLine, type ClippedLines } from "../mvt/rings";
import {
  resolveTokens,
  type CompiledLayer,
  type FilterFeature,
} from "../style/compileStyle";
import { mergeLines } from "../symbols/mergeLines";
import { poleOfInaccessibility } from "../symbols/polylabel";
import type {
  GlyphDependency,
  SymbolFeature,
  SymbolGeometryType,
} from "./vectorTileData";

type CollectSymbols = {
  addLayer(
    mapLayer: number,
    inputSource: VectorTileLayer,
    selectedProperties: readonly number[],
    mapFeature: (itemIndex: number) => FilterFeature,
  ): void;
  finish(): {
    symbols: SymbolFeature[];
    symbolCoordinates: Int32Array<ArrayBuffer>;
    symbolParts: Uint32Array<ArrayBuffer>;
    glyphs: GlyphDependency[];
  };
};

const selectProperties = (
  properties: FilterFeature["properties"],
  names: CompiledLayer["referencedProperties"],
): FilterFeature["properties"] => {
  if (names === "all") return properties;
  const selectedProperties: Record<string, VectorValue> = Object.create(null);
  for (const name of names)
    if (Object.hasOwn(properties, name))
      selectedProperties[name] = properties[name]!;
  return selectedProperties;
};

const dependsOnZoom = (kind: string) =>
  kind === "camera" || kind === "composite";

const symbolString = (value: unknown): string => String(value ?? "");

/** Only token-enabled style fields expand placeholders. */
export const featureSymbolString = (
  mapLayer: CompiledLayer,
  fieldName: "text-field" | "icon-image",
  zoomLevel: number,
  mapFeature: FilterFeature,
): string => {
  const inputValue = symbolString(
    mapLayer.layout[fieldName]!.evaluate({ zoom: zoomLevel }, mapFeature),
  );
  return mapLayer.tokens.includes(fieldName)
    ? resolveTokens(mapFeature.properties, inputValue)
    : inputValue;
};

const transformText = (content: string, transform: unknown) =>
  transform === "uppercase"
    ? content.toLocaleUpperCase()
    : transform === "lowercase"
      ? content.toLocaleLowerCase()
      : content;

/** Join paths for line placement at the source tile zoom. */
const placements = (mapLayer: CompiledLayer, zoomLevel: number) => {
  const expression = mapLayer.layout["symbol-placement"]!;
  const placement = expression.evaluate({ zoom: zoomLevel });
  const dynamic = dependsOnZoom(expression.kind);
  return {
    points: dynamic || placement === "point",
    lines: dynamic || placement !== "point",
    merging: placement === "line",
  };
};

const geometryKind = (type: number): SymbolGeometryType | undefined =>
  type === GeometryType.Point
    ? "point"
    : type === GeometryType.LineString
      ? "line"
      : type === GeometryType.Polygon
        ? "polygon"
        : undefined;

const insideTile = (x: number, y: number) =>
  x >= 0 && x < VECTOR_TILE_EXTENT && y >= 0 && y < VECTOR_TILE_EXTENT;

/** Resolve text at the source zoom and group needed glyphs by stack. */
export const createSymbolCollector = (
  mapLayers: readonly CompiledLayer[],
  zoomLevel: number,
): CollectSymbols => {
  const mapSymbols: SymbolFeature[] = [];
  const clippedLine: ClippedLines = { points: [], parts: [] };
  const fontGlyphs = new Map<string, Set<number>>();

  const addPoint = (tileX: number, tileY: number) => {
    clippedLine.points.push(tileX, tileY);
  };

  return {
    addLayer(index, source, selectedProperties, featureOf) {
      const mapLayer = mapLayers[index]!;
      const { layout: layoutSpec } = mapLayer;
      const textField = layoutSpec["text-field"]!;
      const textFont = layoutSpec["text-font"]!;
      const iconImage = layoutSpec["icon-image"]!;
      const sortKey = layoutSpec["symbol-sort-key"]!;
      const includesText =
        (textField.kind !== "constant" ||
          symbolString(textField.evaluate({ zoom: zoomLevel })).length > 0) &&
        (textFont.kind !== "constant" ||
          (textFont.evaluate({ zoom: zoomLevel }) as unknown[]).length > 0);
      const iconAtZoom = dependsOnZoom(iconImage.kind);
      const includesIcon =
        iconImage.kind !== "constant" ||
        symbolString(iconImage.evaluate({ zoom: zoomLevel })).length > 0;
      if (!includesText && !includesIcon) return;
      const ordered =
        sortKey.kind !== "constant" ||
        sortKey.evaluate({ zoom: zoomLevel }) !== undefined;
      const { points, lines: paths, merging } = placements(mapLayer, zoomLevel);
      const referenced = mapLayer.referencedProperties;

      type Candidate = {
        readonly feature: number;
        readonly type: SymbolGeometryType;
        readonly evaluated: FilterFeature;
        readonly text?: string;
        readonly fontStack?: string;
        readonly lines: readonly (readonly number[])[];
      };
      const { coordinates: coords, partPoints } = source;
      const choices: Candidate[] = [];
      for (const feature of selectedProperties) {
        const type = geometryKind(source.types[feature]!);
        if (!type) continue;
        const evaluatedValue = featureOf(feature);
        let content = "";
        let fontFamily: string | undefined;
        if (includesText) {
          content = transformText(
            featureSymbolString(
              mapLayer,
              "text-field",
              zoomLevel,
              evaluatedValue,
            ),
            layoutSpec["text-transform"]!.evaluate(
              { zoom: zoomLevel },
              evaluatedValue,
            ),
          );
          if (content.length > 0)
            fontFamily = (
              textFont.evaluate({ zoom: zoomLevel }, evaluatedValue) as string[]
            ).join(",");
        }
        const canDrawIcon =
          includesIcon &&
          (iconAtZoom ||
            featureSymbolString(
              mapLayer,
              "icon-image",
              zoomLevel,
              evaluatedValue,
            ).length > 0);
        if (content.length === 0 && !canDrawIcon) continue;
        const lineParts: number[][] = [];
        if (type === "line" || (paths && type === "polygon"))
          for (
            let piece = source.featureParts[feature]!;
            piece < source.featureParts[feature + 1]!;
            piece++
          )
            lineParts.push(
              Array.from(
                coords.subarray(
                  2 * partPoints[piece]!,
                  2 * partPoints[piece + 1]!,
                ),
              ),
            );
        choices.push({
          feature,
          type,
          evaluated: evaluatedValue,
          ...(fontFamily !== undefined
            ? { text: content, fontStack: fontFamily }
            : {}),
          lines: lineParts,
        });
      }

      for (const option of merging ? mergeLines(choices) : choices) {
        const {
          feature: mapFeature,
          type,
          evaluated,
          text: content,
          fontStack: fontFamily,
        } = option;
        const pointFirst = clippedLine.points.length / 2;
        const firstPart = clippedLine.parts.length;
        const partStart = source.featureParts[mapFeature]!;
        const partEnd = source.featureParts[mapFeature + 1]!;
        if (points) {
          if (type === "point") {
            for (let piece = partStart; piece < partEnd; piece++)
              for (
                let position = partPoints[piece]!;
                position < partPoints[piece + 1]!;
                position++
              ) {
                const tileX = coords[2 * position]!;
                const tileY = coords[2 * position + 1]!;
                if (insideTile(tileX, tileY)) addPoint(tileX, tileY);
              }
          } else if (type === "line") {
            for (const pathLine of option.lines) {
              const tileX = pathLine[0]!;
              const tileY = pathLine[1]!;
              if (pathLine.length >= 2 && insideTile(tileX, tileY))
                addPoint(tileX, tileY);
            }
          } else {
            for (const shape of classifyRings(source, mapFeature)) {
              const labelPoint = poleOfInaccessibility(
                shape.map((piece) => ({
                  coordinates: coords,
                  first: partPoints[piece]!,
                  end: partPoints[piece + 1]!,
                })),
                16,
              );
              const x = Math.round(labelPoint.x);
              const y = Math.round(labelPoint.y);
              if (insideTile(labelPoint.x, labelPoint.y)) addPoint(x, y);
            }
          }
        }
        const numPoints = clippedLine.points.length / 2 - pointFirst;
        if (paths)
          for (const pathLine of option.lines)
            clipLine(
              pathLine,
              0,
              pathLine.length / 2,
              0,
              0,
              VECTOR_TILE_EXTENT,
              VECTOR_TILE_EXTENT,
              clippedLine,
            );
        const partCount = clippedLine.parts.length - firstPart;
        if (partCount > 0)
          clippedLine.parts.push(clippedLine.points.length / 2);
        if (numPoints === 0 && partCount === 0) continue;

        if (fontFamily !== undefined && content !== undefined) {
          let charCodes = fontGlyphs.get(fontFamily);
          if (!charCodes) fontGlyphs.set(fontFamily, (charCodes = new Set()));
          for (const char of content) charCodes.add(char.codePointAt(0)!);
        }
        const properties = selectProperties(evaluated.properties, referenced);
        const lookupKey = ordered
          ? (sortKey.evaluate({ zoom: zoomLevel }, evaluated) as
              | number
              | undefined)
          : undefined;
        mapSymbols.push({
          layer: index,
          feature: mapFeature,
          ...(evaluated.id !== undefined ? { id: evaluated.id } : {}),
          type,
          pointFirst,
          pointCount: numPoints,
          firstPart,
          partCount,
          ...(fontFamily !== undefined && content !== undefined
            ? { text: content, fontStack: fontFamily }
            : {}),
          ...(lookupKey !== undefined && lookupKey !== null
            ? { sortKey: lookupKey }
            : {}),
          properties,
        });
      }
    },
    finish() {
      return {
        symbols: mapSymbols,
        symbolCoordinates: Int32Array.from(clippedLine.points),
        symbolParts: Uint32Array.from(clippedLine.parts),
        glyphs: [...fontGlyphs]
          .sort(([a], [second]) => (a < second ? -1 : a > second ? 1 : 0))
          .map(([fontFamily, charCodes]) => ({
            fontStack: fontFamily,
            codePoints: Uint32Array.from([...charCodes].sort((a, b) => a - b)),
          })),
      };
    },
  };
};

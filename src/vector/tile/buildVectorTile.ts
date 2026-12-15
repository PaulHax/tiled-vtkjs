import type { TileId } from "../../core/webMercator";
import {
  GeometryType,
  decodeVectorTile,
  featureProperties,
  type VectorTileLayer,
} from "../mvt/vectorTile";
import type {
  CompiledLayer,
  FilterFeature,
  ResolvedVectorSource,
} from "../style/compileStyle";
import { hasFillOutline } from "../style/evaluatePaint";
import { addPolygonFeature, createFillBuilder } from "../tessellate/fillBucket";
import {
  addLine,
  createLineBuilder,
  type LineBuilder,
  type LineCap,
  type LineJoin,
} from "../tessellate/lineBucket";
import { createSymbolCollector } from "./symbolFeatures";
import type { DrawRange, VectorTileData } from "./vectorTileData";

/** Outlines inherit MapLibre's default stroke layout. */
const MAX_OUTLINE_MITER = 2;
const MAX_OUTLINE_ROUND = 1.05;

/**
 * Overzoom can raise the style zoom indefinitely. Only the coarsest source tiles
 * support underzoom.
 */
export const layerNeededAt = (
  mapLayer: Pick<CompiledLayer, "maxzoom">,
  zoomLevel: number,
  inputSource: Pick<ResolvedVectorSource, "minzoom">,
): boolean => zoomLevel <= inputSource.minzoom || mapLayer.maxzoom > zoomLevel;

/** Allow one level of drift between image and anchor zoom. */
const needsSymbolsAt = (
  mapLayer: Pick<CompiledLayer, "maxzoom">,
  zoomLevel: number,
  inputSource: Pick<ResolvedVectorSource, "minzoom">,
): boolean =>
  layerNeededAt({ maxzoom: mapLayer.maxzoom + 1 }, zoomLevel, inputSource);

const createFeatureLookup = (layer: VectorTileLayer) => {
  const features: FilterFeature[] = [];
  return (index: number): FilterFeature => {
    const identifier = layer.ids[index]!;
    return (features[index] ??= {
      type: layer.types[index] as GeometryType,
      ...(Number.isNaN(identifier) ? {} : { id: identifier }),
      properties: featureProperties(layer, index),
    });
  };
};

type IndexRange = Pick<DrawRange, "firstIndex" | "indexCount">;
type GeometryRanges = { fill?: IndexRange; line?: IndexRange };

const appendFeatureLines = (
  builder: LineBuilder,
  inputSource: VectorTileLayer,
  itemIndex: number,
  join: LineJoin,
  cap: LineCap,
  miterLimit: number,
  roundLimit: number,
): void => {
  const type = inputSource.types[itemIndex];
  if (type !== GeometryType.LineString && type !== GeometryType.Polygon) return;
  for (
    let piece = inputSource.featureParts[itemIndex]!;
    piece < inputSource.featureParts[itemIndex + 1]!;
    piece++
  )
    addLine(
      builder,
      inputSource.coordinates,
      inputSource.partPoints[piece]!,
      inputSource.partPoints[piece + 1]!,
      type === GeometryType.Polygon,
      join,
      cap,
      miterLimit,
      roundLimit,
    );
};

type VectorBuildConfig = Readonly<{
  layers: readonly CompiledLayer[];
  source: string;
  sourceZoom: Pick<ResolvedVectorSource, "minzoom" | "maxzoom">;
  tile: TileId;
}>;

/** Build geometry for the requested layers from one encoded tile. */
export const buildVectorTileData = (
  byteView: Uint8Array,
  {
    layers: mapLayers,
    source: inputSource,
    sourceZoom,
    tile: mapTile,
  }: VectorBuildConfig,
): VectorTileData => {
  const zoomLevel = mapTile.z;
  const layerIndices: number[] = [];
  const sourceLayers: string[] = [];
  const outlineGroups = new Set<number>();
  mapLayers.forEach((mapLayer, layerIndex) => {
    if (mapLayer.source !== inputSource || mapLayer.sourceLayer === undefined)
      return;
    const needed = mapLayer.type === "symbol" ? needsSymbolsAt : layerNeededAt;
    if (!needed(mapLayer, zoomLevel, sourceZoom)) return;
    layerIndices.push(layerIndex);
    sourceLayers.push(mapLayer.sourceLayer);
    if (hasFillOutline(mapLayer)) outlineGroups.add(mapLayer.geometryLayer);
  });
  const decoded = decodeVectorTile(byteView, { layers: sourceLayers });
  const fillStyle = createFillBuilder();
  const pathLine = createLineBuilder();
  const features = new Map<
    VectorTileLayer,
    ReturnType<typeof createFeatureLookup>
  >();
  const geometry = new Map<number, GeometryRanges>();
  const fillBuckets: DrawRange[] = [];
  const paths: DrawRange[] = [];
  const mapSymbols = createSymbolCollector(mapLayers, zoomLevel);

  for (const index of layerIndices) {
    const layer = mapLayers[index]!;
    const sourceLayer = decoded.layers.get(layer.sourceLayer!);
    if (!sourceLayer) continue;
    const batch = layer.geometryLayer;
    let ranges = geometry.get(batch);
    if (!ranges) {
      let featureAt = features.get(sourceLayer);
      if (!featureAt) {
        featureAt = createFeatureLookup(sourceLayer);
        features.set(sourceLayer, featureAt);
      }
      const matchingFeatures: number[] = [];
      for (let i = 0; i < sourceLayer.length; i++)
        if (layer.filter(zoomLevel, featureAt(i))) matchingFeatures.push(i);
      if (layer.type === "symbol") {
        mapSymbols.addLayer(index, sourceLayer, matchingFeatures, featureAt);
        continue;
      }

      const firstFill = fillStyle.indices.length;
      const firstLine = pathLine.indices.length;
      if (layer.type === "fill") {
        const outline = outlineGroups.has(batch);
        for (const feature of matchingFeatures) {
          if (sourceLayer.types[feature] !== GeometryType.Polygon) continue;
          addPolygonFeature(fillStyle, sourceLayer, feature);
          if (outline)
            appendFeatureLines(
              pathLine,
              sourceLayer,
              feature,
              "miter",
              "butt",
              MAX_OUTLINE_MITER,
              MAX_OUTLINE_ROUND,
            );
        }
      } else {
        const layout = layer.layout;
        const cap = layout["line-cap"]!.evaluate({
          zoom: zoomLevel,
        }) as LineCap;
        const miterLimit = layout["line-miter-limit"]!.evaluate({
          zoom: zoomLevel,
        }) as number;
        const roundLimit = layout["line-round-limit"]!.evaluate({
          zoom: zoomLevel,
        }) as number;
        const join = layout["line-join"]!;
        for (const feature of matchingFeatures)
          appendFeatureLines(
            pathLine,
            sourceLayer,
            feature,
            join.evaluate({ zoom: zoomLevel }, featureAt(feature)) as LineJoin,
            cap,
            miterLimit,
            roundLimit,
          );
      }
      ranges = {};
      if (fillStyle.indices.length > firstFill)
        ranges.fill = {
          firstIndex: firstFill,
          indexCount: fillStyle.indices.length - firstFill,
        };
      if (pathLine.indices.length > firstLine)
        ranges.line = {
          firstIndex: firstLine,
          indexCount: pathLine.indices.length - firstLine,
        };
      geometry.set(batch, ranges);
    }
    if (ranges.fill) fillBuckets.push({ layer: index, ...ranges.fill });
    if (ranges.line && (layer.type === "line" || hasFillOutline(layer)))
      paths.push({ layer: index, ...ranges.line });
  }

  return {
    tile: { z: mapTile.z, x: mapTile.x, y: mapTile.y },
    fillVertices: fillStyle.vertices.finish(),
    lineVertices: pathLine.vertices.finish(),
    fillIndices: fillStyle.indices.finish(),
    lineIndices: pathLine.indices.finish(),
    fills: fillBuckets,
    lines: paths,
    ...mapSymbols.finish(),
  };
};

export const inflateVectorTile = async (
  byteView: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> => {
  if (byteView[0] !== 0x1f || byteView[1] !== 0x8b) return byteView;
  const stream = new Blob([byteView])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

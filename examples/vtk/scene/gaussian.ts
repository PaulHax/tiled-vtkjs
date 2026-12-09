import {
  parseTileset,
  parseTilesetDocument,
  readTilesetDocumentBytes,
} from "../../../src/tiles3d/tilesetSource";
import {
  createTilesetRequestPolicy,
  fetchTilesetRequest,
} from "../../../src/tiles3d/requestPolicy";
import type { TilesetOptions } from "tiled-vtkjs/scene";
import { DATASETS } from "./gaussianDatasets";
import { tilesetPlacement } from "./tilesetPlacement";

export const GAUSSIAN_CITY = DATASETS[0]!;

export const createGaussianSource = () => {
  const source = {
    label: GAUSSIAN_CITY.label,
    endpoint: "/gaussian-city/tileset.json",
    location: { kind: "tiles-url" as const, value: GAUSSIAN_CITY.url },
    mapRegion: "jastrzebia-gora" as const,
    replacesTerrain: true,
    attribution: GAUSSIAN_CITY,
  };
  return {
    ...source,
    async prepare(signal: AbortSignal) {
      const request = new URL(source.endpoint, location.href);
      const response = await fetchTilesetRequest(
        createTilesetRequestPolicy(request.href),
        request.href,
        undefined,
        signal,
      );
      if (!response.ok)
        throw new Error(
          `Gaussian tileset: HTTP ${response.status} (${request.pathname})`,
        );
      const content = await readTilesetDocumentBytes(response, signal);
      const document = parseTilesetDocument(content);
      const parsed = parseTileset(document, { documentUrl: request.href });
      const placement = tilesetPlacement(parsed.root, true);
      const fetchTileset: TilesetOptions["fetchTileset"] = async (
        _url,
        { signal },
      ) => {
        signal?.throwIfAborted();
        return new Response(content);
      };
      return {
        ...source,
        endpoint: request.href,
        tilesetToScene: placement.tilesetToScene,
        view: {
          center: [...placement.center] as [number, number, number],
          distance: placement.radius * 2.8,
          bounds: placement.bounds,
        },
        fetchTileset,
      };
    },
  };
};

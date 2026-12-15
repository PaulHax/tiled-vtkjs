import { TileResponseError, readTileTransport } from "../../core/tileResponse";
import type { TileId } from "../../core/webMercator";
import type { ResolvedVectorSource } from "../style/compileStyle";
import { vectorRequest, type VectorRequestPolicy } from "../style/loadStyle";

/** Select a template by coordinate and flip y for TMS. */
export const vectorTileUrl = (
  inputSource: Pick<ResolvedVectorSource, "tiles" | "scheme">,
  { z: tileZ, x: tileX, y: tileY }: TileId,
): string => {
  const template =
    inputSource.tiles[(tileX + tileY) % inputSource.tiles.length]!;
  const tileRow = inputSource.scheme === "tms" ? 2 ** tileZ - 1 - tileY : tileY;
  return template
    .replaceAll("{z}", String(tileZ))
    .replaceAll("{x}", String(tileX))
    .replaceAll("{y}", String(tileRow));
};

/** Use the style's fetch rules. Both 204 and 404 indicate empty content. */
export const fetchVectorTile = async (
  requestPolicy: VectorRequestPolicy,
  href: string,
  abortSignal: AbortSignal,
): Promise<ArrayBuffer> => {
  const pendingRequest = vectorRequest(requestPolicy, href, abortSignal);
  const response = await readTileTransport("Cannot fetch vector tile", () =>
    fetch(pendingRequest.url, pendingRequest.init),
  );
  if (response.status === 204) return new ArrayBuffer(0);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) return new ArrayBuffer(0);
    throw new TileResponseError("Vector tile", response.status);
  }
  return readTileTransport("Cannot read vector tile data", () =>
    response.arrayBuffer(),
  );
};

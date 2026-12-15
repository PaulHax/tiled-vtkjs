import { Binary, Info, Las, type Copc } from "copc";

import type { RangeGetter } from "./copcTileSource";

// Most files fit the header and all VLRs in the first request.
const HEADER_BYTES = 64 * 1024;

/** Follow the COPC info record straight to the root, skipping the EVLR scan. */
export const openCopc = async (read: RangeGetter): Promise<Copc> => {
  const prefix = await read(0, HEADER_BYTES);
  const readRange = async (begin: number, end: number) => {
    return end <= prefix.byteLength
      ? prefix.slice(begin, end)
      : read(begin, end);
  };
  const header = Las.Header.parse(
    await readRange(0, Las.Constants.minHeaderLength),
  );
  const variableRecords: Las.Vlr[] = [];
  for (
    let itemIndex = 0, cursor = header.headerLength;
    itemIndex < header.vlrCount;
    itemIndex += 1
  ) {
    const contentOffset = cursor + Las.Constants.vlrHeaderLength;
    const vlr = Las.Vlr.parse(await readRange(cursor, contentOffset), false);
    variableRecords.push({ ...vlr, contentOffset });
    cursor = contentOffset + vlr.contentLength;
  }
  const readContent = (vlr: Las.Vlr) =>
    readRange(vlr.contentOffset, vlr.contentOffset + vlr.contentLength);
  const infoRecord = Las.Vlr.find(variableRecords, "copc", 1);
  if (!infoRecord) throw new Error("Missing COPC info record");
  const info = Info.parse(await readContent(infoRecord));
  const projectionRecord = Las.Vlr.find(
    variableRecords,
    "LASF_Projection",
    2112,
  );
  const projectionWkt = projectionRecord?.contentLength
    ? Binary.toCString(await readContent(projectionRecord)) || undefined
    : undefined;
  const extraBytesVlr = Las.Vlr.find(variableRecords, "LASF_Spec", 4);
  const eb = extraBytesVlr
    ? Las.ExtraBytes.parse(await readContent(extraBytesVlr))
    : [];
  return { header, vlrs: variableRecords, info, wkt: projectionWkt, eb };
};

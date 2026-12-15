import { retryTileRequest } from "../../core/retryPolicy";
import {
  fetchTilesetResponse,
  resolveTilesetRequestUrl,
  TilesetRequestError,
} from "../requestPolicy";
import type { DecodeTileRequest, DecodeWasmUrls } from "./types";
import { TileDependencyAuthorizationError } from "./types";
import {
  decodeSource,
  type DecodeTileOptions,
  type GltfJson,
} from "./gltfTypes";

const dependencyPolicy = (pendingRequest: DecodeTileRequest) => {
  if (!pendingRequest.requestPolicy)
    throw new TilesetRequestError(
      "rules",
      decodeSource(pendingRequest),
      "External glTF files require a tileset request policy",
    );
  return pendingRequest.requestPolicy;
};

export const fetchDependencyResponse = (
  pendingRequest: DecodeTileRequest,
  resourceUrl: string,
  abortSignal: AbortSignal,
): Promise<Response> =>
  fetchTilesetResponse(
    dependencyPolicy(pendingRequest),
    resourceUrl,
    "external glTF resource",
    abortSignal,
    {
      authorizationError: (status) =>
        new TileDependencyAuthorizationError(
          decodeSource(pendingRequest),
          status,
        ),
    },
  );

const hasControlCharacter = (value: string) => {
  for (let i = 0; i < value.length; i++)
    if (value.charCodeAt(i) < 32) return true;
  return false;
};

const validUrl = (item: string, caption: string): string => {
  if (!item || hasControlCharacter(item)) {
    throw new Error(`${caption} is empty or contains a control character`);
  }
  try {
    return new URL(item).href;
  } catch {
    throw new Error(`${caption} must be an absolute URL`);
  }
};

type DataUriInfo = {
  mediaType?: string;
  payload: string;
  base64: boolean;
};

const dataUriDescriptor = (item: string): DataUriInfo | null => {
  if (!/^data:/iu.test(item)) return null;
  if (hasControlCharacter(item)) {
    throw new Error("glTF data URI contains a control character");
  }
  const comma = item.indexOf(",");
  if (comma < 5) throw new Error("glTF data URI lacks a payload separator");
  const [type, ...parameters] = item.slice(5, comma).split(";");
  const mediaType = type || undefined;
  if (
    mediaType !== undefined &&
    !/^[!#$&^_.+\-\w]+\/[!#$&^_.+\-\w]+$/u.test(mediaType)
  ) {
    throw new Error("Malformed media type in glTF data URI");
  }

  const base64Data = parameters.at(-1)?.toLowerCase() === "base64";
  const mediaParameters = base64Data ? parameters.slice(0, -1) : parameters;
  if (
    mediaParameters.some(
      (parameter) => !/^[!#$&^_.+\-\w]+=[^;\s]*$/u.test(parameter),
    )
  ) {
    throw new Error("Malformed parameters in glTF data URI");
  }
  const payload = item.slice(comma + 1);
  if (base64Data) {
    if (
      payload.length % 4 !== 0 ||
      !/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/u.test(
        payload,
      )
    ) {
      throw new Error("glTF data URI contains malformed base64");
    }
  } else if (
    /%(?![\dA-Fa-f]{2})/u.test(payload) ||
    /[^\x20-\x7e]/u.test(payload) ||
    /[#?]/u.test(payload)
  ) {
    throw new Error("Invalid escaping in glTF data URI");
  }
  return {
    ...(mediaType ? { mediaType: mediaType.toLowerCase() } : {}),
    payload,
    base64: base64Data,
  };
};

export const decodeDataUri = (
  inputValue: string,
): { bytes: Uint8Array; mediaType?: string } | null => {
  const description = dataUriDescriptor(inputValue);
  if (!description) return null;
  let byteView: Uint8Array;
  if (description.base64) {
    const decodedData = atob(description.payload);
    byteView = Uint8Array.from(decodedData, (character) =>
      character.charCodeAt(0),
    );
  } else {
    const out: number[] = [];
    for (
      let itemIndex = 0;
      itemIndex < description.payload.length;
      itemIndex += 1
    ) {
      const character = description.payload[itemIndex]!;
      if (character === "%") {
        out.push(
          Number.parseInt(
            description.payload.slice(itemIndex + 1, itemIndex + 3),
            16,
          ),
        );
        itemIndex += 2;
      } else {
        out.push(character.charCodeAt(0));
      }
    }
    byteView = Uint8Array.from(out);
  }
  return {
    bytes: byteView,
    ...(description.mediaType ? { mediaType: description.mediaType } : {}),
  };
};

export const wasmModules = (
  wasm: DecodeWasmUrls | undefined,
): Record<string, unknown> => {
  const imports: Record<string, unknown> = {};
  if (wasm?.draco) {
    imports["draco_wasm_wrapper.js"] = validUrl(
      wasm.draco.wrapperUrl,
      "URL for the Draco wrapper",
    );
    imports["draco_decoder.wasm"] = validUrl(
      wasm.draco.wasmUrl,
      "URL for Draco WebAssembly",
    );
  }
  if (wasm?.basis) {
    imports["basis_encoder.js"] = validUrl(
      wasm.basis.encoderUrl,
      "URL for the Basis encoder",
    );
    imports["basis_encoder.wasm"] = validUrl(
      wasm.basis.wasmUrl,
      "URL for the Basis WebAssembly encoder",
    );
  }
  return imports;
};

export const dependencyUrl = (
  pendingRequest: DecodeTileRequest,
  inputValue: string,
): string =>
  resolveTilesetRequestUrl(
    dependencyPolicy(pendingRequest),
    inputValue,
    pendingRequest.contentUrl,
    decodeSource(pendingRequest),
  );

const dependencyAliases = (
  contentUrl: string,
  inputValue: string,
): readonly string[] => {
  const resourceUrls: string[] = [];
  let active = inputValue;
  for (;;) {
    resourceUrls.push(new URL(active, contentUrl).href);
    let decodedData: string;
    try {
      decodedData = decodeURIComponent(active);
    } catch {
      // Escapes may decode to a bare percent.
      return resourceUrls;
    }
    if (decodedData === active) return resourceUrls;
    active = decodedData;
  }
};

export const dependencyAllowlist = (
  pendingRequest: DecodeTileRequest,
  documentJson: GltfJson,
): {
  external: ReadonlyMap<string, string>;
  embedded: ReadonlyMap<string, string>;
} => {
  const externalData = new Map<string, string>();
  const inlineData = new Map<string, string>();
  for (const { uri: candidate } of [
    ...(documentJson.buffers ?? []),
    ...(documentJson.images ?? []),
  ]) {
    if (!candidate) continue;
    if (dataUriDescriptor(candidate)) {
      inlineData.set(candidate, candidate);
      inlineData.set(new URL(candidate).href, candidate);
      // loaders.gl 4 resolves mixed-case data URIs as paths. Use the already
      // authorized payload.
      inlineData.set(
        `${new URL(".", pendingRequest.contentUrl).href}${candidate}`,
        candidate,
      );
      continue;
    }
    const canonical = dependencyUrl(pendingRequest, candidate);
    for (const requestUrl of dependencyAliases(
      pendingRequest.contentUrl,
      candidate,
    )) {
      externalData.set(requestUrl, canonical);
    }
    externalData.set(canonical, canonical);
  }
  return { external: externalData, embedded: inlineData };
};

export const fetchManagedDependency = async (
  pendingRequest: DecodeTileRequest,
  resourceUrl: string,
  settings: DecodeTileOptions,
): Promise<ArrayBuffer> => {
  let reservedBytes = 0;
  const reserve = async (byteView: number) => {
    if (byteView <= reservedBytes) return;
    await settings.reserveMemory?.(byteView - reservedBytes);
    reservedBytes = byteView;
  };
  return retryTileRequest(
    pendingRequest.requestPolicy ? "external glTF resource" : resourceUrl,
    async (abortSignal) => {
      if (settings.fetchDependency) {
        const byteView = await settings.fetchDependency(resourceUrl);
        await reserve(byteView.byteLength * 2);
        return byteView;
      }
      const reply = await fetchDependencyResponse(
        pendingRequest,
        resourceUrl,
        abortSignal,
      );
      if (!settings.reserveMemory) return reply.arrayBuffer();
      const declaredLength = Number(reply.headers.get("content-length"));
      try {
        if (Number.isFinite(declaredLength) && declaredLength > 0)
          await reserve(declaredLength * 2);
      } catch (cause) {
        await reply.body?.cancel().catch(() => {});
        throw cause;
      }
      if (!reply.body) {
        const byteView = await reply.arrayBuffer();
        await reserve(byteView.byteLength * 2);
        return byteView;
      }
      const decoder = reply.body.getReader();
      const sections: Uint8Array[] = [];
      let spanLength = 0;
      try {
        while (true) {
          const nextValue = await decoder.read();
          if (nextValue.done) break;
          spanLength += nextValue.value.byteLength;
          await reserve(spanLength * 2);
          sections.push(nextValue.value);
        }
        const out = new Uint8Array(spanLength);
        let cursor = 0;
        for (const block of sections) {
          out.set(block, cursor);
          cursor += block.length;
        }
        return out.buffer;
      } catch (cause) {
        await decoder.cancel().catch(() => {});
        throw cause;
      } finally {
        decoder.releaseLock();
      }
    },
  );
};

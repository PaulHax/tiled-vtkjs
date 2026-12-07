import type { DecodeWasmUrls } from "../tiles3d/decode/types";

export type DecodeAssets = {
  readonly tilesetWorker: string;
  readonly copcWorker: string;
  readonly lazPerfWasm: string;
  readonly wasm: DecodeWasmUrls;
};

export type DecodeAssetOptions = Partial<Omit<DecodeAssets, "wasm">> & {
  readonly base?: string | URL;
  readonly wasm?: DecodeWasmUrls;
};

export const decodeAssets = ({
  base,
  tilesetWorker = "tiles3dDecodeWorker.classic.js",
  copcWorker = "copcWorker.js",
  lazPerfWasm = "laz-perf.wasm",
  wasm,
}: DecodeAssetOptions = {}): DecodeAssets => {
  const root = new URL(base ?? import.meta.url, import.meta.url);
  if (base && !root.pathname.endsWith("/")) root.pathname += "/";
  const url = (name: string) => new URL(name, root).href;
  return {
    tilesetWorker: url(tilesetWorker),
    copcWorker: url(copcWorker),
    lazPerfWasm: url(lazPerfWasm),
    wasm: wasm ?? {
      draco: {
        wrapperUrl: url("tiles3d-codecs/draco_wasm_wrapper.js"),
        wasmUrl: url("tiles3d-codecs/draco_decoder.wasm"),
      },
      basis: {
        encoderUrl: url("tiles3d-codecs/basis_encoder.js"),
        wasmUrl: url("tiles3d-codecs/basis_encoder.wasm"),
      },
    },
  };
};

import { expect, it } from "vitest";
import { decodeAssets } from "./index";

it("resolves decoder files relative to the module or a hosted directory", () => {
  const defaultAssets = decodeAssets();
  expect(defaultAssets.tilesetWorker).toMatch(
    /^file:.*\/tiles3dDecodeWorker\.classic\.js$/,
  );
  expect(decodeAssets({ base: "https://example.test/scene/decoder" })).toEqual({
    tilesetWorker:
      "https://example.test/scene/decoder/tiles3dDecodeWorker.classic.js",
    copcWorker: "https://example.test/scene/decoder/copcWorker.js",
    lazPerfWasm: "https://example.test/scene/decoder/laz-perf.wasm",
    wasm: {
      draco: {
        wrapperUrl:
          "https://example.test/scene/decoder/tiles3d-codecs/draco_wasm_wrapper.js",
        wasmUrl:
          "https://example.test/scene/decoder/tiles3d-codecs/draco_decoder.wasm",
      },
      basis: {
        encoderUrl:
          "https://example.test/scene/decoder/tiles3d-codecs/basis_encoder.js",
        wasmUrl:
          "https://example.test/scene/decoder/tiles3d-codecs/basis_encoder.wasm",
      },
    },
  });
});

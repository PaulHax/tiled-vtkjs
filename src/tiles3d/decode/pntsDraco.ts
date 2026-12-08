import { loadLibrary } from "@loaders.gl/worker-utils";
import {
  TilesetUnsupportedError,
  TilesetValidationError,
} from "../tilesetSource";
import type { DecodePntsOptions } from "./pnts";
import type { DecodeWasmUrls } from "./types";

type PointCloud = { readonly ptr: number; num_points(): number };
type DecoderBuffer = { Init(bytes: Uint8Array, length: number): void };
type Attribute = {
  readonly ptr: number;
  num_components(): number;
  data_type(): number;
};
type DecodeStatus = { ok(): boolean };
type DracoArray = { GetValue(index: number): number };
type DracoDecoder = {
  GetEncodedGeometryType(input: DecoderBuffer): number;
  DecodeBufferToPointCloud(
    input: DecoderBuffer,
    cloud: PointCloud,
  ): DecodeStatus;
  GetAttributeByUniqueId(cloud: PointCloud, id: number): Attribute;
  GetAttributeFloatForAllPoints(
    cloud: PointCloud,
    attribute: Attribute,
    result: DracoArray,
  ): boolean;
  GetAttributeUInt32ForAllPoints(
    cloud: PointCloud,
    attribute: Attribute,
    result: DracoArray,
  ): boolean;
  GetAttributeUInt8ForAllPoints(
    cloud: PointCloud,
    attribute: Attribute,
    result: DracoArray,
  ): boolean;
};
type DracoModule = {
  Decoder: new () => DracoDecoder;
  DecoderBuffer: new () => DecoderBuffer;
  PointCloud: new () => PointCloud;
  DracoFloat32Array: new () => DracoArray;
  DracoUInt8Array: new () => DracoArray;
  DracoUInt32Array: new () => DracoArray;
  POINT_CLOUD: number;
  DT_FLOAT32: number;
  DT_UINT8: number;
  DT_UINT16: number;
  DT_UINT32: number;
  destroy(handle: object): void;
};
type DracoFactory = {
  (options: {
    wasmBinary: ArrayBuffer;
    onModuleLoaded(module: DracoModule): void;
  }): unknown;
};

const runtimes = new Map<string, Promise<{ module: DracoModule }>>();

const loadDraco = (urls: NonNullable<DecodeWasmUrls["draco"]>) => {
  const key = JSON.stringify([urls.wrapperUrl, urls.wasmUrl]);
  let runtime = runtimes.get(key);
  if (!runtime) {
    runtime = Promise.all([
      loadLibrary(urls.wrapperUrl) as Promise<unknown>,
      loadLibrary(urls.wasmUrl) as Promise<unknown>,
    ]).then(async ([library, wasmBinary]) => {
      const moduleExport = library as {
        DracoDecoderModule?: DracoFactory;
        default?: DracoFactory;
      } | null;
      const scope = globalThis as typeof globalThis & {
        DracoDecoderModule?: DracoFactory;
      };
      const factory =
        typeof library === "function"
          ? (library as DracoFactory)
          : (moduleExport?.default ??
            moduleExport?.DracoDecoderModule ??
            scope.DracoDecoderModule);
      if (
        typeof factory !== "function" ||
        !(wasmBinary instanceof ArrayBuffer)
      ) {
        throw new Error("invalid Draco WASM module");
      }
      return new Promise<{ module: DracoModule }>((resolve) => {
        // The Emscripten module implements then(); resolve a plain wrapper.
        factory({
          wasmBinary,
          onModuleLoaded: (module) => resolve({ module }),
        });
      });
    });
    runtimes.set(key, runtime);
    void runtime.catch(() => runtimes.delete(key));
  }
  return runtime;
};

export const pntsDracoDecoder =
  (
    urls: DecodeWasmUrls["draco"],
  ): NonNullable<DecodePntsOptions["decodeDraco"]> =>
  async (bytes, properties, count, path) => {
    if (!urls)
      throw new TilesetUnsupportedError("PNTS Draco decoder URLs", path);
    const { module } = await loadDraco(urls).catch(() => {
      throw new TilesetValidationError(
        path,
        "could not initialize the injected PNTS Draco decoder",
      );
    });
    const decoder = new module.Decoder();
    const input = new module.DecoderBuffer();
    const cloud = new module.PointCloud();
    try {
      input.Init(bytes, bytes.byteLength);
      if (decoder.GetEncodedGeometryType(input) !== module.POINT_CLOUD) {
        throw new TilesetValidationError(path, "expected a Draco point cloud");
      }
      const status = decoder.DecodeBufferToPointCloud(input, cloud);
      if (!status.ok() || !cloud.ptr || cloud.num_points() !== count) {
        throw new TilesetValidationError(
          path,
          "Draco point count or payload is invalid",
        );
      }
      const values: Record<string, Float32Array | Uint8Array | Uint32Array> =
        Object.create(null);
      for (const [semantic, id] of Object.entries(properties)) {
        const float = semantic === "POSITION" || semantic === "NORMAL";
        const batchId = semantic === "BATCH_ID";
        const components = batchId ? 1 : semantic === "RGBA" ? 4 : 3;
        const attribute = decoder.GetAttributeByUniqueId(cloud, id);
        if (
          !attribute.ptr ||
          attribute.num_components() !== components ||
          !(batchId
            ? [module.DT_UINT8, module.DT_UINT16, module.DT_UINT32].includes(
                attribute.data_type(),
              )
            : attribute.data_type() ===
              (float ? module.DT_FLOAT32 : module.DT_UINT8))
        ) {
          throw new TilesetValidationError(
            path,
            "Draco attribute does not match " + semantic,
          );
        }
        const workspace = float
          ? new module.DracoFloat32Array()
          : batchId
            ? new module.DracoUInt32Array()
            : new module.DracoUInt8Array();
        try {
          const extracted = float
            ? decoder.GetAttributeFloatForAllPoints(cloud, attribute, workspace)
            : batchId
              ? decoder.GetAttributeUInt32ForAllPoints(
                  cloud,
                  attribute,
                  workspace,
                )
              : decoder.GetAttributeUInt8ForAllPoints(
                  cloud,
                  attribute,
                  workspace,
                );
          if (!extracted)
            throw new TilesetValidationError(
              path,
              "failed to read Draco " + semantic,
            );
          const output = float
            ? new Float32Array(count * components)
            : batchId
              ? new Uint32Array(count)
              : new Uint8Array(count * components);
          for (let i = 0; i < output.length; i += 1)
            output[i] = workspace.GetValue(i);
          values[semantic] = output;
        } finally {
          module.destroy(workspace);
        }
      }
      return values;
    } finally {
      module.destroy(cloud);
      module.destroy(input);
      module.destroy(decoder);
    }
  };

import type { StreamedMemberContext } from "../core/streamedMember";
import type { DecodeWorkerPoolHandle } from "./decode";
import { createTiles3dMember } from "./member";
import type { Tiles3dMemberConfig } from "./memberTypes";
import type { TileContentAdapterFactory } from "./contentAdapter";
import { createMeshContentAdapter } from "./meshContentAdapter";

export const createWebGpuTiles3dMember = (
  context: StreamedMemberContext,
  config: Tiles3dMemberConfig,
  workers: DecodeWorkerPoolHandle,
  createContentAdapter: TileContentAdapterFactory = (options) =>
    createMeshContentAdapter({ ...options, backend: "webgpu" }),
) =>
  createTiles3dMember(context, config, {
    workers,
    textureCapabilities: {
      capabilityKey: "webgpu-rgba",
      compressedFormats: [],
    },
    createContentAdapter,
  });

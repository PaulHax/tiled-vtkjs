import type { StreamedMemberContext } from "../core/streamedMember";
import type { DecodeWorkerPoolHandle } from "./decode";
import { createTiles3dMember } from "./member";
import type { Tiles3dMemberConfig } from "./memberTypes";
import { createMeshContentAdapter } from "./meshContentAdapter";

export const createWebGpuMeshMember = (
  context: StreamedMemberContext,
  config: Tiles3dMemberConfig,
  workers: DecodeWorkerPoolHandle,
) =>
  createTiles3dMember(context, config, {
    workers,
    textureCapabilities: {
      capabilityKey: "webgpu-rgba",
      compressedFormats: [],
    },
    createContentAdapter: (options) =>
      createMeshContentAdapter({ ...options, backend: "webgpu" }),
  });

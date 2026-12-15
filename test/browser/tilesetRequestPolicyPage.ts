import { decodeAssets } from "tiled-vtkjs/assets";
import {
  createStreamingScene,
  sceneFrameAt,
  tileset3d,
  type TilesetOptions,
} from "tiled-vtkjs/scene";
import type { TilesetFetch, RequestRules } from "tiled-vtkjs/tiles3d";
import { lookAt } from "tiled-vtkjs/webgpu";

type ReportedError = {
  name?: string;
  message?: string;
  stack?: string;
  cause?: string;
};
type RunResult = { error: ReportedError } | { picked: true };
type MountConfig = Omit<TilesetOptions, "tilesetToScene" | "onError"> & {
  jsonOnlyDocument?: unknown;
};

const viewCamera = lookAt([3, -0.25, 0.25], [0, -0.25, 0.25], [0, 0, 1], {
  viewportCssPx: [128, 128],
  verticalFov: Math.PI / 4,
});
const identityKey = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const publicError = (failure: unknown): ReportedError => {
  if (!(failure instanceof Error)) return { message: String(failure) };
  return {
    name: failure.name,
    message: failure.message,
    stack: failure.stack,
    cause: failure.cause instanceof Error ? failure.cause.message : undefined,
  };
};
const fetchJsonOnly =
  (doc: unknown): TilesetFetch =>
  async () =>
    // JSON alone cannot satisfy a byte request.
    ({
      ok: true,
      status: 200,
      json: async () => doc,
    }) as unknown as Awaited<ReturnType<TilesetFetch>>;
const mount = async ({ jsonOnlyDocument, ...options }: MountConfig) => {
  const observed = Promise.withResolvers<RunResult>();
  const reportedErrors: ReportedError[] = [];
  const onError = (failure: unknown) => {
    const row = publicError(failure);
    reportedErrors.push(row);
    observed.resolve({ error: row });
  };
  const viewer = createStreamingScene({
    container: document.querySelector("main")!,
    frame: sceneFrameAt({ lon: 0, lat: 0, height: 0 }),
    initialCamera: viewCamera,
    assets: decodeAssets({
      tilesetWorker: new URL("/worker.js", location.href).href,
    }),
    background: [0, 0, 0],
    onError,
  });
  const resource = viewer.add(
    tileset3d({
      ...options,
      ...(jsonOnlyDocument === undefined
        ? {}
        : { fetchTileset: fetchJsonOnly(jsonOnlyDocument) }),
      tilesetToScene: identityKey,
      onError,
    }),
  );
  const layerMember = await resource.ready.catch(() => undefined);
  if (layerMember) {
    const pick = () => {
      if (layerMember.pick(viewCamera, 64, 64)?.status === "hit") {
        observed.resolve({ picked: true });
      }
    };
    viewer.onFrame(pick);
    pick();
  }
  Object.assign(window, {
    tilesetPolicyMember: {
      result: observed.promise,
      setRequestRules: (requestRules: RequestRules) => {
        if (!layerMember) throw new Error("Could not mount tileset");
        layerMember.setRequestRules(requestRules);
      },
      diagnostics: () => ({
        errors: reportedErrors,
        scene: viewer.stats(),
        tileset: layerMember?.stats(),
      }),
      release: () => viewer.dispose(),
    },
  });
};
Object.assign(window, { tilesetPolicyFixture: { mount } });

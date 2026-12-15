/** Track cache residency, pages and draws as movement stops. */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { afterEach, expect, it, vi } from "vitest";

import { lookAt, type SceneCamera } from "../../core/sceneCamera";
import { createResourcePipeline } from "../../core/stream/resourcePipeline";
import type {
  DecodedTileContent,
  DecodeWorkerPoolHandle,
} from "../decode/types";
import { installDecodeWorker } from "../decode/workerRuntime";
import { createTilesetStream, type TilesetPageTile } from "./tilesetStream";

const rect = (tileX: number, tileY: number, halfSize: number) => ({
  box: [tileX, tileY, 0, halfSize, 0, 0, 0, halfSize, 0, 0, 0, halfSize],
});

const leaf = (
  fieldName: string,
  tileX: number,
  tileY: number,
  halfSize: number,
) => ({
  boundingVolume: rect(tileX, tileY, halfSize),
  geometricError: 0,
  content: { uri: `${fieldName}.glb` },
});

const TILESET_URL = {
  asset: { version: "1.1" },
  geometricError: 400,
  root: {
    boundingVolume: rect(0, 0, 64),
    geometricError: 200,
    refine: "REPLACE",
    content: { uri: "root.glb" },
    children: [
      {
        boundingVolume: rect(-32, 0, 32),
        geometricError: 40,
        content: { uri: "west.glb" },
        children: [
          leaf("west-a", -48, -16, 16),
          leaf("west-b", -16, -16, 16),
          leaf("west-c", -48, 16, 16),
          leaf("west-d", -16, 16, 16),
        ],
      },
      {
        boundingVolume: rect(32, 0, 32),
        geometricError: 40,
        refine: "ADD",
        content: { uri: "east.glb" },
        children: [leaf("east-a", 48, -16, 16), leaf("east-b", 16, 16, 16)],
      },
    ],
  },
};

const inlineWorkers = (): DecodeWorkerPoolHandle => {
  const inFlight = new Map<
    number,
    {
      resolve(observed: DecodedTileContent): void;
      reject(cause: unknown): void;
    }
  >();
  const context = {
    onmessage: null as ((evt: MessageEvent<unknown>) => void) | null,
    postMessage(detail: unknown) {
      const reply = detail as {
        kind: string;
        jobId: number;
        result?: DecodedTileContent;
        error?: unknown;
      };
      const job = inFlight.get(reply.jobId);
      inFlight.delete(reply.jobId);
      if (reply.kind === "complete") job?.resolve(reply.result!);
      else job?.reject(new Error(String(reply.error)));
    },
  };
  installDecodeWorker(context);
  let nextValue = 0;
  return {
    hasCapacity: () => true,
    decode(pendingRequest) {
      const jobId = ++nextValue;
      const promise = new Promise<DecodedTileContent>((fulfill, fail) =>
        inFlight.set(jobId, { resolve: fulfill, reject: fail }),
      );
      context.onmessage!({
        data: { kind: "decode", jobId, request: pendingRequest },
      } as MessageEvent<unknown>);
      return { promise, cancel() {} };
    },
  };
};

type Triple = readonly [number, number, number];

const sceneView = ([eye, target]: readonly [Triple, Triple]): SceneCamera =>
  lookAt([...eye], [...target], [0, 0, 1], {
    viewportCssPx: [800, 600],
    verticalFov: Math.PI / 3,
    near: 0.5,
  });

// Start each frame after the previous requests finish.
const waitUntilStable = async (
  assets: ReturnType<typeof createResourcePipeline>,
) => {
  for (;;) {
    await new Promise<void>((fulfill) => setTimeout(fulfill, 0));
    const { active, pending: inFlight } = assets.requests.stats();
    if (!inFlight && !active.network && !active.decode) return;
  }
};

afterEach(() => vi.useRealTimers());

it("keeps cache entries and pages resident on idle frames", async () => {
  // Fix the clock for request expiry.
  vi.useFakeTimers({ toFake: ["performance"] });
  const tileContent = await readFile(
    new URL(
      "../../../test/fixtures/tiles3d-decode/meshopt-quad.glb",
      import.meta.url,
    ),
  );
  const assets = createResourcePipeline(1e9, () => {}, 4);
  const flagged: string[] = [];
  const markUsed = assets.cache.markUsed;
  assets.cache.markUsed = (identifier, frameState) => {
    flagged.push(identifier);
    markUsed(identifier, frameState);
  };
  const kept: string[] = [];
  const layerMember = createTilesetStream({
    endpoint: "https://tiles.test/tileset.json",
    revision: "retention",
    tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    workers: inlineWorkers(),
    budget: {},
    splatCoverageCutoff: 0.5,
    resources: assets,
    isReady: () => true,
    rendererBytes: () => 0,
    retainContent: (contentPage: TilesetPageTile) =>
      kept.push(contentPage.mesh!.id),
    fetchTileset: async () => new Response(JSON.stringify(TILESET_URL)),
    fetchContent: async () => new Response(tileContent.slice()),
  });

  const still = (total: number, eye: Triple, target: Triple) =>
    Array.from({ length: total }, () => [eye, target] as const);
  const renderViews = [
    ...still(8, [0, -600, 300], [0, 0, 0]),
    ...still(8, [-48, -70, 30], [-48, -16, 0]),
    ...still(8, [40, -60, 25], [40, -10, 0]),
    ...still(4, [0, -600, 300], [0, 0, 0]),
  ];
  const checksum = createHash("sha256");
  let prior: { marked: string[]; retained: string[] } | undefined;
  let idleFrames = 0;
  for (const [itemIndex, pose] of renderViews.entries()) {
    const frameState = itemIndex + 1;
    assets.beginFrame(frameState, frameState * 16);
    layerMember.setSceneCamera(sceneView(pose));
    flagged.length = 0;
    kept.length = 0;
    const passes = layerMember.engine.stats.passes;
    layerMember.prepareFrame();
    const used = { marked: [...flagged].sort(), retained: [...kept] };
    if (layerMember.engine.stats.passes === passes && prior) {
      idleFrames += 1;
      expect(used).toEqual(prior);
    }
    prior = used;
    const displayed = layerMember
      .drawSet()
      .displayed.map((contentPage) => contentPage.mesh?.id ?? "-");
    checksum.update(
      `${frameState}|${used.marked.join()}|${used.retained.join()}|${displayed.join()}\n`,
    );
    assets.submit(false);
    assets.endFrame();
    await waitUntilStable(assets);
  }
  expect(idleFrames).toBeGreaterThan(0);
  expect(checksum.digest("hex")).toBe(RESIDENCY_HASH);
  layerMember.dispose();
});

const RESIDENCY_HASH =
  "e981c7b9a33050a3d0d3b3879dd013ec190cc6f706e6692037c8a5eb7cf0c3d4";

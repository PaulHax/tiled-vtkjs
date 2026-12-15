import { afterEach, expect, it, vi } from "vitest";

import { loadStages } from "../../core/stream/loadStages";
import { createRequestQueue } from "../../core/stream/requestQueue";
import type { DecodeWorkerPoolHandle } from "../decode/types";
import { createTilesetRequestPolicy } from "../requestPolicy";
import {
  createTilesetStages,
  type TilesetContentSlot,
  type TilesetSlotRecord,
} from "./tilesetStages";
import type { DocumentSubtree } from "./tilesetDocuments";

const waitUntilStable = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

// Resource Timing indexes protocols by fetch URL.
const mockResourceTiming = (protocols: Record<string, string>) =>
  vi
    .spyOn(performance, "getEntriesByName")
    .mockImplementation((fieldName: string) =>
      protocols[fieldName]
        ? [
            {
              name: fieldName,
              nextHopProtocol: protocols[fieldName],
            } as unknown as PerformanceEntry,
          ]
        : [],
    );

afterEach(() => {
  vi.restoreAllMocks();
});

type Kind = "content" | "subtree";

const testHarness = (protocol: string) => {
  const baseUrl = "https://tiles.test/root/tileset.json";
  const requestPolicy = createTilesetRequestPolicy(baseUrl);
  const pending = createRequestQueue({ decodeSlots: 1 });
  const downloaded: string[] = [];
  const blocked: (() => void)[] = [];
  const fetchResource = (href: string) => {
    downloaded.push(href);
    return new Promise<Response>((fulfill) => {
      blocked.push(() => fulfill(new Response(new Uint8Array(8))));
    });
  };
  const workerPool: DecodeWorkerPoolHandle = {
    decode: () => ({ promise: new Promise(() => {}), cancel() {} }),
    hasCapacity: () => true,
  } as unknown as DecodeWorkerPoolHandle;
  const stages = createTilesetStages({
    revision: "r",
    workers: workerPool,
    tilesetToScene: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    eye: () => undefined,
    splatCoverageCutoff: 0.5,
    fetchContent: fetchResource,
    fetchSubtree: fetchResource,
    policy: () => requestPolicy,
    onUnauthorized() {},
  });
  const doc = {
    url: baseUrl,
    depth: 0,
    ancestors: new Set<string>(),
    packet: { asset: {} },
  };
  mockResourceTiming(
    Object.fromEntries(
      Array.from({ length: 20 }, (_, itemIndex) => [
        `https://tiles.test/root/tile${itemIndex}.bin`,
        protocol,
      ]),
    ),
  );
  const stage = (kind: Kind, itemIndex: number) => {
    const uri = `tile${itemIndex}.bin`;
    return kind === "content"
      ? stages.content(`c${itemIndex}`, {
          id: `t${itemIndex}`,
          document: doc,
          tile: { id: `${itemIndex}`, worldTransform: [], refine: "REPLACE" },
          reference: { uri, path: uri },
          externalId: `t${itemIndex}`,
        } as unknown as TilesetContentSlot)
      : stages.subtree(`s${itemIndex}`, {
          id: `s${itemIndex}`,
          url: uri,
          document: doc,
          descriptor: {
            subtreePath: uri,
            subdivisionScheme: "QUADTREE",
            subtreeLevels: 2,
            contentTemplates: [],
          },
        } as unknown as DocumentSubtree);
  };
  const load = (kind: Kind, itemIndex: number, priority: number) =>
    loadStages<TilesetSlotRecord | unknown>(
      pending,
      stage(kind, itemIndex),
      () => priority,
    );
  return { queue: pending, fetched: downloaded, held: blocked, load };
};

it.each<Kind>(["content", "subtree"])(
  "fills six HTTP/1.1 slots in priority order for %s",
  async (category) => {
    const {
      queue: pending,
      fetched,
      held: blocked,
      load,
    } = testHarness("http/1.1");
    const handles = [load(category, 0, 1)];
    await waitUntilStable();
    blocked[0]!();
    await waitUntilStable();
    for (let itemIndex = 1; itemIndex <= 9; itemIndex += 1)
      handles.push(load(category, itemIndex, itemIndex));
    await waitUntilStable();
    expect(fetched.slice(1)).toEqual(
      [9, 8, 7, 6, 5, 4].map(
        (tileIndex) => `https://tiles.test/root/tile${tileIndex}.bin`,
      ),
    );
    blocked[1]!();
    await waitUntilStable();
    expect(fetched.slice(7)).toEqual(["https://tiles.test/root/tile3.bin"]);
    pending.dispose();
    await Promise.allSettled(handles.map((ticket) => ticket.result));
  },
);

it("admits sixteen simultaneous requests on one HTTP/2 origin", async () => {
  const { queue: pending, fetched, held: blocked, load } = testHarness("h2");
  const handles = [load("content", 0, 1)];
  await waitUntilStable();
  blocked[0]!();
  await waitUntilStable();
  for (let itemIndex = 1; itemIndex <= 19; itemIndex += 1)
    handles.push(load("content", itemIndex, itemIndex));
  await waitUntilStable();
  expect(fetched).toHaveLength(17);
  pending.dispose();
  await Promise.allSettled(handles.map((ticket) => ticket.result));
});

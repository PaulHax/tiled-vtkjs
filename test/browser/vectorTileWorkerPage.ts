import { loadStyle } from "../../src/vector/style/loadStyle";
import { createVectorTileWorkers } from "../../src/vector/tile/vectorTileWorkers";
import type { VectorTileData } from "../../src/vector/tile/vectorTileData";
import { fetchVectorTile } from "../../src/vector/tile/vectorTileRequest";

const statusElement = document.querySelector<HTMLOutputElement>("#status")!;
const TEST_TILE = { z: 14, x: 2621, y: 6331 };

const sha256 = async (storage: ArrayBuffer) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", storage)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);

const summary = async (testData: VectorTileData) => ({
  tile: testData.tile,
  fills: testData.fills,
  lines: testData.lines,
  types: [
    testData.fillVertices.constructor.name,
    testData.lineVertices.constructor.name,
    testData.fillIndices.constructor.name,
    testData.lineIndices.constructor.name,
  ],
  hashes: {
    fillVertices: await sha256(testData.fillVertices.buffer),
    fillIndices: await sha256(testData.fillIndices.buffer),
    lineVertices: await sha256(testData.lineVertices),
    lineIndices: await sha256(testData.lineIndices.buffer),
  },
});

const gzip = async (byteView: ArrayBuffer) =>
  new Response(
    new Blob([byteView]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();

const runFixture = async () => {
  const mapStyle = await loadStyle(
    location.origin + "/vector/style/positron.json",
  );
  const workerPool = createVectorTileWorkers(mapStyle);
  const abortSignal = new AbortController().signal;
  const contentUrl = location.origin + "/vector/omt-z14.mvt";
  const byteView = await fetchVectorTile(
    mapStyle.requestPolicy,
    contentUrl,
    abortSignal,
  );
  const zipped = await gzip(byteView.slice(0));
  const job = { source: "openmaptiles", tile: TEST_TILE, bytes: byteView };
  const plain = await workerPool.decode(job, abortSignal);
  const detachedAfterPost = byteView.byteLength;
  const inflated = await workerPool.decode(
    { ...job, bytes: zipped },
    abortSignal,
  );

  const abortController = new AbortController();
  const reason = new DOMException("Tile out of view", "AbortError");
  const abandoned = workerPool.decode(
    {
      ...job,
      bytes: await fetchVectorTile(
        mapStyle.requestPolicy,
        contentUrl,
        abortSignal,
      ),
    },
    abortController.signal,
  );
  const pendingBeforeAbort = workerPool.pending();
  abortController.abort(reason);
  const pendingAfterAbort = workerPool.pending();
  const rejectedWithReason = (job: Promise<unknown>) =>
    job.then(
      () => false,
      (error: unknown) => error === reason,
    );
  const cancelled = await rejectedWithReason(abandoned);
  const early = await rejectedWithReason(
    workerPool.decode(
      { ...job, bytes: new ArrayBuffer(0) },
      abortController.signal,
    ),
  );
  const updated = await workerPool.decode(
    {
      ...job,
      bytes: await fetchVectorTile(
        mapStyle.requestPolicy,
        contentUrl,
        abortSignal,
      ),
    },
    abortSignal,
  );
  const pendingAtEnd = workerPool.pending();
  workerPool.dispose();
  const disposed = await workerPool
    .decode({ ...job, bytes: new ArrayBuffer(0) }, abortSignal)
    .then(
      () => "resolved",
      (cause: unknown) => (cause as Error).name,
    );

  statusElement.dataset.result = JSON.stringify({
    plain: await summary(plain),
    inflated: await summary(inflated),
    after: await summary(updated),
    detachedAfterPost,
    pendingBeforeAbort,
    pendingAfterAbort,
    cancelled,
    early,
    pendingAtEnd,
    disposed,
  });
  statusElement.value = "done";
};

runFixture().catch((error: unknown) => {
  statusElement.value = "error: " + String(error);
});

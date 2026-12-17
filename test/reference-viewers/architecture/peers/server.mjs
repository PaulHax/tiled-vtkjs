import { createServer } from "node:http";
import { createSecureServer } from "node:http2";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";

const gone = (r) => (r.stream ? r.stream.destroyed : r.destroyed);
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".glb": "model/gltf-binary",
  ".pgm": "application/octet-stream",
  ".bin": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".xml": "application/xml",
  ".ktx2": "image/ktx2",
};

// Each active transfer gets an equal share.
export function createSharedLink(mbps) {
  const throughput = (mbps * 1e6) / 8 / 1000;
  const active = new Set();
  let lastItem = performance.now();
  let timer;
  let activeMs = 0;
  let byteView = 0;
  const advanceWidth = () => {
    const timestamp = performance.now();
    const elapsed = timestamp - lastItem;
    lastItem = timestamp;
    if (active.size) {
      activeMs += elapsed;
      const fraction = (elapsed * throughput) / active.size;
      for (const transfer of active) transfer.remaining -= fraction;
    }
    for (const transfer of active)
      if (transfer.remaining <= 0.5) {
        active.delete(transfer);
        transfer.done();
      }
    clearTimeout(timer);
    if (!active.size) return;
    let minimum = Infinity;
    for (const transfer of active)
      minimum = Math.min(minimum, transfer.remaining);
    timer = setTimeout(
      advanceWidth,
      Math.max(0.5, (minimum * active.size) / throughput),
    );
  };
  return {
    mbps,
    transfer: (dimension) =>
      new Promise((done) => {
        advanceWidth();
        byteView += dimension;
        active.add({ remaining: Math.max(1, dimension), done });
        advanceWidth();
      }),
    stats() {
      advanceWidth();
      return { mbps, bytes: byteView, busyMs: activeMs };
    },
  };
}

export function createBenchServer({
  cacheDir,
  roots,
  latencyMs = 20,
  mbps = 0,
  offline = false,
  levelTiles,
  link: anchor = null,
  beforeDelivery,
}) {
  const net = { latencyMs, mbps };
  let log = [];
  const deliveryDone = new WeakMap();
  const waitForRequests = () =>
    Promise.all(log.map((record) => deliveryDone.get(record)));
  const requests = (clear = false) => {
    const current = log;
    if (clear) log = [];
    return current;
  };
  const epoch = () => performance.timeOrigin + performance.now();
  const inflightUpstream = new Map();
  let upstreamActive = 0;
  const upstreamQueue = [];
  const slot = () =>
    new Promise((r) => {
      if (upstreamActive < 12) {
        upstreamActive++;
        r();
      } else upstreamQueue.push(r);
    });
  const release = () => {
    const next = upstreamQueue.shift();
    if (next) next();
    else upstreamActive--;
  };

  const upstreamFor = (path, search) => {
    if (path.startsWith("/p/")) {
      const m = /^\/p\/(https?)\/([^/]+)(\/.*)?$/.exec(path);
      if (!m) return null;
      return `${m[1]}://${m[2]}${m[3] ?? "/"}${search}`;
    }
    if (path.startsWith("/gaussian-city/")) {
      if (
        !/^\/gaussian-city\/(?:tileset\.json|build_summary\.json|tiles\/\d+\/\d+\.glb)$/.test(
          path,
        )
      )
        return null;
      return (
        "https://3d-tiles-rendererjs-3dgs-plugin.vercel.app/api/blob/JastrebiaGora/" +
        path.slice("/gaussian-city/".length)
      );
    }
    return null;
  };

  const cached = async (url) => {
    const key = createHash("sha256").update(url).digest("hex");
    const dir = join(cacheDir, key.slice(0, 2));
    const metaPath = join(dir, key + ".json");
    const bodyPath = join(dir, key + ".bin");
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8"));
      return { ...meta, body: await readFile(bodyPath), hit: true };
    } catch {}
    if (offline)
      return {
        status: 504,
        type: "text/plain",
        body: Buffer.from("offline miss"),
        hit: false,
        miss: true,
      };
    if (!inflightUpstream.has(url)) {
      inflightUpstream.set(
        url,
        (async () => {
          await slot();
          try {
            let lastError;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const response = await fetch(url, {
                  redirect: "follow",
                  headers: { "user-agent": "tile-benchmark-cache" },
                });
                const body = Buffer.from(await response.arrayBuffer());
                const meta = {
                  url,
                  status: response.status,
                  type:
                    response.headers.get("content-type") ??
                    "application/octet-stream",
                };
                if (
                  response.status === 200 ||
                  response.status === 404 ||
                  response.status === 204
                ) {
                  await mkdir(dir, { recursive: true });
                  await writeFile(bodyPath, body);
                  await writeFile(metaPath, JSON.stringify(meta));
                }
                return { ...meta, body, hit: false };
              } catch (error) {
                lastError = error;
              }
            }
            throw lastError;
          } finally {
            release();
            inflightUpstream.delete(url);
          }
        })(),
      );
    }
    return inflightUpstream.get(url);
  };

  const sendBody = async (request, reply, entry, record) => {
    if (net.latencyMs > 0)
      await new Promise((r) => setTimeout(r, net.latencyMs));
    if (gone(reply)) return;
    let body = entry.body;
    let status = entry.status;
    const headers = {
      "content-type": entry.type,
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=86400",
      "accept-ranges": "bytes",
    };
    const range =
      request.headers.range &&
      /^bytes=(\d+)-(\d*)$/.exec(request.headers.range);
    if (range && status === 200) {
      const start = Number(range[1]);
      const end = range[2]
        ? Math.min(Number(range[2]), body.length - 1)
        : body.length - 1;
      headers["content-range"] = `bytes ${start}-${end}/${body.length}`;
      body = body.subarray(start, end + 1);
      status = 206;
    }
    headers["content-length"] = body.length;
    reply.writeHead(status, headers);
    record.status = status;
    record.bytes = body.length;
    if (anchor) {
      const block = 16384;
      for (let cursor = 0; cursor < body.length; cursor += block) {
        const piece = body.subarray(cursor, cursor + block);
        await anchor.transfer(piece.length);
        if (gone(reply)) return;
        reply.write(piece);
      }
      reply.end();
    } else if (net.mbps > 0) {
      const chunk = 16384;
      const bytesPerMs = (net.mbps * 1e6) / 8 / 1000;
      for (let offset = 0; offset < body.length; offset += chunk) {
        if (gone(reply)) return;
        reply.write(body.subarray(offset, offset + chunk));
        await new Promise((r) =>
          setTimeout(r, Math.min(chunk, body.length - offset) / bytesPerMs),
        );
      }
      reply.end();
    } else reply.end(body);
  };

  const handler = (staticRoots) => async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = decodeURIComponent(url.pathname);
    if (path === "/__bench/log") {
      const out = requests(url.searchParams.has("clear"));
      response.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
      });
      response.end(JSON.stringify(out));
      return;
    }
    if (path === "/__bench/net") {
      if (url.searchParams.has("latency"))
        net.latencyMs = Number(url.searchParams.get("latency"));
      if (url.searchParams.has("mbps"))
        net.mbps = Number(url.searchParams.get("mbps"));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(net));
      return;
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET, HEAD",
      });
      response.end();
      return;
    }
    const upstream = upstreamFor(path, url.search);
    if (upstream) {
      const record = { t0: epoch(), path: path + url.search, aborted: false };
      log.push(record);
      let finished = false;
      response.on("finish", () => {
        finished = true;
      });
      deliveryDone.set(
        record,
        new Promise((resolve) => {
          response.once("close", () => {
            record.t1 = epoch();
            if (!finished) record.aborted = true;
            resolve();
          });
        }),
      );
      try {
        const entry = await cached(upstream);
        record.hit = entry.hit;
        record.sourceStatus = entry.status;
        if (
          levelTiles &&
          entry.status === 200 &&
          path.includes("/USGSImageryOnly/MapServer/tile/")
        ) {
          const level = Number(path.split("/").at(-3));
          const tile = levelTiles[level];
          if (!tile || tile.length > entry.body.length)
            throw new Error("Cannot match imagery response size");
          entry.body = Buffer.alloc(entry.body.length);
          tile.copy(entry.body);
          entry.type = "image/png";
          record.imageryLevel = level;
        }
        if (entry.miss) record.miss = true;
        await beforeDelivery?.(record);
        await sendBody(request, response, entry, record);
      } catch (error) {
        record.error = String(error);
        if (!response.headersSent) response.writeHead(502);
        response.end();
      }
      return;
    }
    // Static files from the first root that has them.
    for (const [prefix, dir] of staticRoots) {
      if (!path.startsWith(prefix)) continue;
      let file = normalize(join(dir, path.slice(prefix.length)));
      if (!file.startsWith(resolve(dir))) break;
      try {
        let info = await stat(file);
        if (info.isDirectory()) {
          file = join(file, "index.html");
          info = await stat(file);
        }
        const body = await readFile(file);
        response.writeHead(200, {
          "content-type": types[extname(file)] ?? "application/octet-stream",
          "cache-control": "no-cache",
          "access-control-allow-origin": "*",
        });
        response.end(body);
        return;
      } catch {}
    }
    response.writeHead(404);
    response.end();
  };
  return { handler, net, link: anchor, roots, requests, waitForRequests };
}

// HTTP/2 over TLS, so the browser is not limited to six connections per host
// as it would be on plain HTTP/1.1 (the public sources are HTTP/2 CDNs).
export async function listen(handler, port = 0, tls) {
  const server = tls
    ? createSecureServer({ ...tls, allowHTTP1: true }, handler)
    : createServer(handler);
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")),
  );
  const bench = createBenchServer({
    cacheDir: args.cache,
    roots: [],
    latencyMs: Number(args.latency ?? 20),
  });
  const nativeServer = await listen(
    bench.handler([["/", args.native]]),
    Number(args["native-port"] ?? 0),
  );
  const peerServer = await listen(
    bench.handler([
      ["/cesium/", args.cesium],
      ["/", args.peers],
    ]),
    Number(args["peer-port"] ?? 0),
  );
  console.log("NATIVE http://127.0.0.1:" + nativeServer.address().port + "/");
  console.log("PEERS http://127.0.0.1:" + peerServer.address().port + "/");
}

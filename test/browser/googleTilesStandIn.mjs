import { once } from "node:events";
import { createServer } from "node:http";

export const FIXTURE_KEY = "fixture-key";
export const ROOT_PATH = "/v1/3dtiles/root.json";
export const entryPath = (generation) =>
  "/v1/3dtiles/datasets/fixture-" + generation + "/entry.json";
export const leafPath = (generation) =>
  "/v1/3dtiles/datasets/fixture-" + generation + "/nested/leaf.json";
export const contentPath = (generation) =>
  "/v1/3dtiles/datasets/fixture-" + generation + "/mesh/credited.glb";
export const sessionValue = (generation) => "fixture-session-" + generation;

const deferred = () => {
  let resolve;
  const promise = new Promise((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};

const tileset = (uri) => ({
  asset: { version: "1.1" },
  geometricError: 40,
  root: {
    refine: "REPLACE",
    geometricError: 0,
    boundingVolume: { sphere: [0, 0, 10, 150] },
    content: { uri },
  },
});

export const withTileCredit = (source, credit, color) => {
  const header = source.subarray(0, 20);
  if (
    header.toString("ascii", 0, 4) !== "glTF" ||
    header.readUInt32LE(4) !== 2 ||
    header.readUInt32LE(8) !== source.length ||
    header.toString("ascii", 16, 20) !== "JSON"
  ) {
    throw new TypeError("The fixture requires a complete GLB 2.0");
  }
  const jsonEnd = 20 + header.readUInt32LE(12);
  const document = JSON.parse(source.subarray(20, jsonEnd));
  document.asset.copyright = credit;
  document.extensionsUsed = [
    ...new Set([...(document.extensionsUsed ?? []), "KHR_materials_unlit"]),
  ];
  for (const material of document.materials ?? []) {
    material.extensions = { ...material.extensions, KHR_materials_unlit: {} };
    material.pbrMetallicRoughness = { baseColorFactor: color };
    material.doubleSided = true;
  }
  const json = Buffer.from(JSON.stringify(document));
  const padded = (json.length + 3) & ~3;
  const binary = source.subarray(jsonEnd);
  const output = Buffer.alloc(20 + padded + binary.length, 0x20);
  header.copy(output);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(padded, 12);
  json.copy(output, 20);
  binary.copy(output, 20 + padded);
  return output;
};

export const startGoogleTilesStandIn = async (
  content,
  { foreignChild } = {},
) => {
  const replies = new Map();
  const requests = [];
  const gates = new Map();
  let current = 1;

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  const serve = async (request, response) => {
    const url = new URL(request.url, "http://fixture.invalid");
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "OPTIONS") {
      response.writeHead(204).end();
      return;
    }
    const row = {
      path: url.pathname,
      query: url.search,
      cookie: request.headers.cookie,
      referrer: request.headers.referer,
      status: 0,
      disconnected: false,
    };
    requests.push(row);
    const queue = gates.get(url.pathname);
    const gate = queue?.shift();
    const send = (status, body, mediaType = "application/json") => {
      row.status = status;
      response
        .writeHead(status, { "Content-Type": mediaType })
        .end(mediaType === "application/json" ? JSON.stringify(body) : body);
      gate?.responded.resolve(row);
    };
    const generation = gate?.retainGeneration ? current : undefined;
    if (gate) {
      if (!queue.length) gates.delete(url.pathname);
      gate.received.resolve(row);
      await gate.resume.promise;
    }
    if (url.searchParams.get("key") !== FIXTURE_KEY) {
      send(403, { error: { message: "Missing or invalid fixture key" } });
      return;
    }
    const forced = replies.get(url.pathname);
    if (forced) {
      replies.delete(url.pathname);
      if (forced.disconnect) {
        row.disconnected = true;
        request.socket.destroy();
      } else if (forced.location) {
        row.status = 307;
        response.writeHead(307, { Location: forced.location }).end();
      } else {
        send(forced.status, { error: { message: forced.message } });
      }
      return;
    }
    if (url.pathname === ROOT_PATH) {
      send(
        200,
        tileset(
          foreignChild ??
            entryPath(current) +
              "?session=" +
              sessionValue(current) +
              "&region=fixture%20area",
        ),
      );
      return;
    }
    const respondingFor = generation ?? current;
    if (url.searchParams.get("session") !== sessionValue(respondingFor)) {
      send(400, {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "Expired session token",
        },
      });
      return;
    }
    if (url.pathname === entryPath(respondingFor)) {
      send(200, tileset("nested/leaf.json?signature=leaf%2Bvalue"));
    } else if (url.pathname === leafPath(respondingFor)) {
      send(200, tileset("../mesh/credited.glb?signature=tile%2Bvalue"));
    } else if (
      url.pathname === contentPath(respondingFor) &&
      content.has(respondingFor)
    ) {
      send(200, content.get(respondingFor), "model/gltf-binary");
    } else {
      send(404, { error: { message: "Unknown fixture tile" } });
    }
  };

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const openGates = new Set();
  return {
    origin: "http://127.0.0.1:" + port,
    requests,
    expire() {
      current += 1;
    },
    rejectOnce(path, status, message) {
      replies.set(path, { status, message });
    },
    disconnectOnce(path) {
      replies.set(path, { disconnect: true });
    },
    redirectOnce(path, location) {
      replies.set(path, { location });
    },
    hold(path, { retainGeneration = false } = {}) {
      const received = deferred();
      const resume = deferred();
      const responded = deferred();
      const gate = { received, resume, responded, retainGeneration };
      const queue = gates.get(path) ?? [];
      queue.push(gate);
      gates.set(path, queue);
      openGates.add(gate);
      return {
        received: received.promise,
        responded: responded.promise,
        release() {
          openGates.delete(gate);
          resume.resolve();
        },
      };
    },
    async close() {
      for (const gate of openGates) gate.resume.resolve();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
};

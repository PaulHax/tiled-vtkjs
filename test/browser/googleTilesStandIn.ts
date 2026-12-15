import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export type StandInRequest = {
  path: string;
  query: string;
  cookie: string | undefined;
  referrer: string | undefined;
  status: number;
  disconnected: boolean;
};

type RequestGate = {
  received: PromiseWithResolvers<StandInRequest>;
  resume: PromiseWithResolvers<void>;
  responded: PromiseWithResolvers<StandInRequest>;
  retainGeneration: boolean;
};
type StubReply =
  | { disconnect: true }
  | { location: string }
  | { status: number; message: string };

export const FIXTURE_KEY = "fixture-key";
export const ROOT_PATH = "/v1/3dtiles/root.json";
export const entryPath = (generation: number) =>
  "/v1/3dtiles/datasets/fixture-" + generation + "/entry.json";
export const leafPath = (generation: number) =>
  "/v1/3dtiles/datasets/fixture-" + generation + "/nested/leaf.json";
export const contentPath = (generation: number) =>
  "/v1/3dtiles/datasets/fixture-" + generation + "/mesh/credited.glb";
export const sessionValue = (generation: number) =>
  "fixture-session-" + generation;

const tileTree = (uri: string) => ({
  asset: { version: "1.1" },
  geometricError: 40,
  root: {
    refine: "REPLACE",
    geometricError: 0,
    boundingVolume: { sphere: [0, 0, 10, 150] },
    content: { uri },
  },
});

export const withTileCredit = (
  fixtureSource: Buffer,
  attribution: string,
  shade: readonly number[],
) => {
  const header = fixtureSource.subarray(0, 20);
  if (
    header.toString("ascii", 0, 4) !== "glTF" ||
    header.readUInt32LE(4) !== 2 ||
    header.readUInt32LE(8) !== fixtureSource.length ||
    header.toString("ascii", 16, 20) !== "JSON"
  ) {
    throw new TypeError("The fixture requires a complete GLB 2.0");
  }
  const jsonEnd = 20 + header.readUInt32LE(12);
  const doc: {
    asset: { copyright?: string };
    extensionsUsed?: string[];
    materials?: {
      extensions?: Record<string, unknown>;
      pbrMetallicRoughness?: unknown;
      doubleSided?: boolean;
    }[];
  } = JSON.parse(fixtureSource.subarray(20, jsonEnd).toString());
  doc.asset.copyright = attribution;
  doc.extensionsUsed = [
    ...new Set([...(doc.extensionsUsed ?? []), "KHR_materials_unlit"]),
  ];
  for (const material of doc.materials ?? []) {
    material.extensions = { ...material.extensions, KHR_materials_unlit: {} };
    material.pbrMetallicRoughness = { baseColorFactor: shade };
    material.doubleSided = true;
  }
  const json = Buffer.from(JSON.stringify(doc));
  const padded = (json.length + 3) & ~3;
  const binary = fixtureSource.subarray(jsonEnd);
  const output = Buffer.alloc(20 + padded + binary.length, 0x20);
  header.copy(output);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(padded, 12);
  json.copy(output, 20);
  binary.copy(output, 20 + padded);
  return output;
};

export const startGoogleTilesStandIn = async (
  tileContent: ReadonlyMap<number, Buffer>,
  { foreignChild }: { foreignChild?: string } = {},
) => {
  const replies = new Map<string, StubReply>();
  const tileRequests: StandInRequest[] = [];
  const requestGates = new Map<string, RequestGate[]>();
  let current = 1;

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  const serve = async (
    pendingRequest: IncomingMessage,
    reply: ServerResponse,
  ) => {
    const href = new URL(pendingRequest.url ?? "/", "http://fixture.invalid");
    reply.setHeader("Access-Control-Allow-Origin", "*");
    reply.setHeader("Cache-Control", "no-store");
    if (pendingRequest.method === "OPTIONS") {
      reply.writeHead(204).end();
      return;
    }
    const currentRow: StandInRequest = {
      path: href.pathname,
      query: href.search,
      cookie: pendingRequest.headers.cookie,
      referrer: pendingRequest.headers.referer,
      status: 0,
      disconnected: false,
    };
    tileRequests.push(currentRow);
    const queue = requestGates.get(href.pathname);
    const gate = queue?.shift();
    const sendMessage = (
      status: number,
      responseBody: Buffer | object,
      mediaType = "application/json",
    ) => {
      currentRow.status = status;
      reply
        .writeHead(status, { "Content-Type": mediaType })
        .end(
          responseBody instanceof Buffer
            ? responseBody
            : JSON.stringify(responseBody),
        );
      gate?.responded.resolve(currentRow);
    };
    const generation = gate?.retainGeneration ? current : undefined;
    if (gate) {
      if (!queue?.length) requestGates.delete(href.pathname);
      gate.received.resolve(currentRow);
      await gate.resume.promise;
    }
    if (href.searchParams.get("key") !== FIXTURE_KEY) {
      sendMessage(403, {
        error: { message: "Missing or invalid fixture key" },
      });
      return;
    }
    const forced = replies.get(href.pathname);
    if (forced) {
      replies.delete(href.pathname);
      if ("disconnect" in forced) {
        currentRow.disconnected = true;
        pendingRequest.socket.destroy();
      } else if ("location" in forced) {
        currentRow.status = 307;
        reply.writeHead(307, { Location: forced.location }).end();
      } else {
        sendMessage(forced.status, { error: { message: forced.message } });
      }
      return;
    }
    if (href.pathname === ROOT_PATH) {
      sendMessage(
        200,
        tileTree(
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
    const mapTile = tileContent.get(respondingFor);
    if (href.searchParams.get("session") !== sessionValue(respondingFor)) {
      sendMessage(400, {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "Expired session token",
        },
      });
      return;
    }
    if (href.pathname === entryPath(respondingFor)) {
      sendMessage(200, tileTree("nested/leaf.json?signature=leaf%2Bvalue"));
    } else if (href.pathname === leafPath(respondingFor)) {
      sendMessage(200, tileTree("../mesh/credited.glb?signature=tile%2Bvalue"));
    } else if (href.pathname === contentPath(respondingFor) && mapTile) {
      sendMessage(200, mapTile, "model/gltf-binary");
    } else {
      sendMessage(404, { error: { message: "Unknown fixture tile" } });
    }
  };

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const openGates = new Set<RequestGate>();
  return {
    origin: "http://127.0.0.1:" + port,
    requests: tileRequests,
    expire() {
      current += 1;
    },
    rejectOnce(filePath: string, status: number, detail: string) {
      replies.set(filePath, { status, message: detail });
    },
    disconnectOnce(filePath: string) {
      replies.set(filePath, { disconnect: true });
    },
    redirectOnce(filePath: string, location: string) {
      replies.set(filePath, { location });
    },
    hold(filePath: string, { retainGeneration = false } = {}) {
      const received = Promise.withResolvers<StandInRequest>();
      const resume = Promise.withResolvers<void>();
      const responded = Promise.withResolvers<StandInRequest>();
      const gate = { received, resume, responded, retainGeneration };
      const queue = requestGates.get(filePath) ?? [];
      queue.push(gate);
      requestGates.set(filePath, queue);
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
      const isClosed = new Promise<void>((fulfill) =>
        server.close(() => fulfill()),
      );
      server.closeAllConnections();
      await isClosed;
    },
  };
};

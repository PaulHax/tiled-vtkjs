import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Browser, Page } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import { browserFor, closeBrowsers } from "./browserSession";

type Observation = {
  request: string;
  auth?: string;
  cookie?: string;
  referrer?: string;
};
type Responder = (response: ServerResponse) => void;
const routes = [
  new Map<string, Responder>(),
  new Map<string, Responder>(),
] as const;
const requests = [
  new Map<string, Observation[]>(),
  new Map<string, Observation[]>(),
] as const;
const origins: string[] = [];
const servers: Server[] = [];
const vertexBounds = { sphere: [0, -0.25, 0.25, 4] };
const document = (uri: string) => ({
  asset: { version: "1.1" },
  geometricError: 8,
  root: {
    refine: "REPLACE",
    geometricError: 0,
    boundingVolume: vertexBounds,
    content: { uri },
  },
});
const json = (response: ServerResponse, uri: string) =>
  response
    .writeHead(200, { "Content-Type": "application/json" })
    .end(JSON.stringify(document(uri)));
let browser: Browser;
let directory: string;
let triangle: string;
let vertices: Buffer;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "tileset-request-policy-"));
  const vtk = resolve("node_modules/@kitware/vtk.js");
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: directory,
      target: "esnext",
      lib: {
        entry: resolve("test/browser/tilesetRequestPolicyPage.mjs"),
        fileName: "request-policy",
        formats: ["es"],
      },
    },
    resolve: {
      alias: [
        { find: /^@kitware\/vtk\.js\/(.+)$/, replacement: vtk + "/$1.js" },
        { find: "@kitware/vtk.js", replacement: join(vtk, "index.js") },
      ],
    },
  });
  const worker = await readFile(resolve("dist/tiles3dDecodeWorker.classic.js"));
  const entry = await readFile(join(directory, "request-policy.js"));
  const gltf = JSON.parse(
    await readFile("test/fixtures/tiles3d-decode/unlit-triangle.gltf", "utf8"),
  );
  vertices = Buffer.from(gltf.buffers[0].uri.split(",")[1], "base64");
  gltf.buffers[0].uri = "../resources/triangle.bin?key=buffer%20value";
  gltf.materials[0].doubleSided = true;
  triangle = JSON.stringify(gltf);
  for (const [index, sourceRoutes] of routes.entries()) {
    const sourceRequests = requests[index]!;
    const server = createServer((request, response) => {
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "authorization");
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (request.method === "OPTIONS") {
        response.writeHead(204).end();
        return;
      }
      if (index === 0 && path === "/") {
        response
          .writeHead(200, { "Content-Type": "text/html" })
          .end(
            '<!doctype html><link rel="icon" href="data:,"/><main style="width:128px;height:128px"></main><script type="module" src="/request-policy.js"></script>',
          );
        return;
      }
      if (
        index === 0 &&
        (path === "/request-policy.js" || path === "/worker.js")
      ) {
        response
          .writeHead(200, { "Content-Type": "text/javascript" })
          .end(path === "/worker.js" ? worker : entry);
        return;
      }
      const seen = sourceRequests.get(path) ?? [];
      seen.push({
        request: request.url ?? "/",
        auth: request.headers.authorization,
        cookie: request.headers.cookie,
        referrer: request.headers.referer,
      });
      sourceRequests.set(path, seen);
      const handler = sourceRoutes.get(path);
      if (handler) handler(response);
      else response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Unable to start the fixture server");
    origins.push("http://127.0.0.1:" + address.port);
    servers.push(server);
  }
  browser = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});

const open = async (options: unknown): Promise<Page> => {
  const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
  await page
    .context()
    .addCookies([
      { name: "ambient", value: "browser-cookie", url: origins[0]! },
    ]);
  await page.goto(origins[0]!);
  await page.waitForFunction(() => "tilesetPolicyFixture" in window);
  await page.evaluate(
    (options) => Reflect.get(window, "tilesetPolicyFixture").mount(options),
    options,
  );
  return page;
};

const outcome = (page: Page) =>
  page.evaluate(() => Reflect.get(window, "tilesetPolicyMember").result);

it("requires a readable byte body from a custom tileset fetcher", async () => {
  routes[0].set("/custom-document/triangle.gltf", (response) =>
    response
      .writeHead(200, { "Content-Type": "model/gltf+json" })
      .end(triangle),
  );
  routes[0].set("/resources/triangle.bin", (response) =>
    response.writeHead(200).end(vertices),
  );
  const page = await open({
    url: origins[0]! + "/custom-document/tileset.json",
    jsonOnlyDocument: document("triangle.gltf"),
  });
  try {
    expect(await outcome(page)).toMatchObject({
      error: {
        name: "TilesetValidationError",
        message: expect.stringContaining("bytes"),
      },
    });
  } finally {
    await page.close();
  }
});

it("uses each owning document and only the latest credentials for its exact destination", async () => {
  const [root, foreign] = origins as [string, string];
  const documentReceived = new Promise<ServerResponse>((resolve) => {
    routes[1].set("/district/deep/child.json", resolve);
  });
  routes[0].set("/source/tileset.json", (response) =>
    json(response, foreign + "/district/deep/child.json?scope=child%20scope"),
  );
  routes[1].set("/district/assets/unlit.gltf", (response) =>
    response
      .writeHead(200, { "Content-Type": "model/gltf+json" })
      .end(triangle),
  );
  routes[1].set("/district/resources/triangle.bin", (response) =>
    response
      .writeHead(200, { "Content-Type": "application/octet-stream" })
      .end(vertices),
  );
  const page = await open({
    url:
      root +
      "/source/tileset.json?scope=root%20scope&root_only=yes&app_key=old",
    allowedOrigins: [foreign],
    requestRules: {
      [root]: {
        headers: { Authorization: "Bearer fixture-root" },
        query: { app_key: "updated" },
      },
      [foreign]: {
        headers: { Authorization: "Bearer fixture-old" },
        query: { access: "old path" },
      },
    },
  });
  try {
    const held = await Promise.race([
      documentReceived,
      outcome(page).then((result) => {
        throw new Error(
          "Child document was never requested: " + JSON.stringify(result),
        );
      }),
    ]);
    await page.evaluate(
      ({ root, foreign }) => {
        Reflect.get(window, "tilesetPolicyMember").setRequestRules({
          [root]: {
            headers: { Authorization: "Bearer fixture-root" },
            query: { app_key: "updated" },
          },
          [foreign]: {
            headers: { Authorization: "Bearer fixture-new" },
            query: { access: "new path" },
          },
        });
      },
      { root, foreign },
    );
    json(held, "../assets/unlit.gltf?signature=asset%2Bvalue");
    expect(await outcome(page)).toEqual({ picked: true });
    expect(requests[0].get("/source/tileset.json")).toEqual([
      {
        request:
          "/source/tileset.json?scope=root%20scope&root_only=yes&app_key=updated",
        auth: "Bearer fixture-root",
        cookie: undefined,
        referrer: undefined,
      },
    ]);
    expect(requests[1].get("/district/deep/child.json")).toEqual([
      {
        request:
          "/district/deep/child.json?scope=child%20scope&access=old%20path",
        auth: "Bearer fixture-old",
        cookie: undefined,
        referrer: undefined,
      },
    ]);
    expect(requests[1].get("/district/assets/unlit.gltf")).toEqual([
      {
        request:
          "/district/assets/unlit.gltf?signature=asset%2Bvalue&scope=child%20scope&access=new%20path",
        auth: "Bearer fixture-new",
        cookie: undefined,
        referrer: undefined,
      },
    ]);
    expect(requests[1].get("/district/resources/triangle.bin")).toEqual([
      {
        request:
          "/district/resources/triangle.bin?key=buffer%20value&signature=asset%2Bvalue&scope=child%20scope&access=new%20path",
        auth: "Bearer fixture-new",
        cookie: undefined,
        referrer: undefined,
      },
    ]);
  } finally {
    await page.close();
  }
});

it("does not follow a redirect or expose credential values through public errors", async () => {
  const [root, foreign] = origins as [string, string];
  routes[0].set("/redirect/tileset.json", (response) =>
    response
      .writeHead(307, {
        Location: foreign + "/redirect-target?token=fixture-secret",
      })
      .end(),
  );
  const page = await open({
    url: root + "/redirect/tileset.json?token=fixture-secret",
    allowedOrigins: [foreign],
    requestRules: {
      [root]: { headers: { Authorization: "Bearer private-fixture" } },
    },
  });
  try {
    const result = await outcome(page);
    expect(result.error).toBeDefined();
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
    expect(JSON.stringify(result)).not.toContain("private-fixture");
    expect(requests[1].get("/redirect-target")).toBeUndefined();
  } finally {
    await page.close();
  }
});

it("does not load content from an origin the application did not list", async () => {
  const [root, foreign] = origins as [string, string];
  routes[0].set("/unlisted/tileset.json", (response) =>
    json(response, foreign + "/unlisted-child.gltf"),
  );
  const page = await open({ url: root + "/unlisted/tileset.json" });
  try {
    const result = await outcome(page);
    expect(result.error?.name).toBe("TilesetRequestError");
    expect(requests[1].get("/unlisted-child.gltf")).toBeUndefined();
  } finally {
    await page.close();
  }
});

it("confines content to the root directory when the application opts in", async () => {
  const [root] = origins as [string, string];
  routes[0].set("/confined/tileset.json", (response) =>
    json(response, "../escaped-content.gltf"),
  );
  const page = await open({
    url: root + "/confined/tileset.json",
    restrictContentToRoot: true,
  });
  try {
    const result = await outcome(page);
    expect(result.error?.name).toBe("TilesetRequestError");
    expect(requests[0].get("/escaped-content.gltf")).toBeUndefined();
  } finally {
    await page.close();
  }
});

it.each([401, 403])(
  "draws a tile after a stale worker dependency returns HTTP %i",
  async (status) => {
    const [root, foreign] = origins as [string, string];
    const prefix = "/worker-refresh-" + status;
    const documentPath = prefix + "/tileset.json";
    const meshPath = prefix + "/assets/unlit.gltf";
    const dependencyPath = prefix + "/resources/triangle.bin";
    const staleSecret = "fixture-expired-worker-value";
    const freshSecret = "fixture-current-worker-value";
    const rules = (secret: string) => ({
      [foreign]: {
        headers: { Authorization: "Bearer " + secret },
        query: { proof: secret },
      },
    });
    const statuses: number[] = [];
    routes[0].set(documentPath, (response) =>
      json(response, foreign + meshPath + "?signature=mesh%20signature"),
    );
    routes[1].set(meshPath, (response) =>
      response
        .writeHead(200, { "Content-Type": "model/gltf+json" })
        .end(triangle),
    );
    const initialDependency = new Promise<ServerResponse>((resolve) => {
      routes[1].set(dependencyPath, (response) => {
        const seen = requests[1].get(dependencyPath) ?? [];
        if (seen.length === 1) {
          resolve(response);
          return;
        }
        const authorized = seen.at(-1)?.auth === "Bearer " + freshSecret;
        const responseStatus = authorized ? 200 : status;
        statuses.push(responseStatus);
        response
          .writeHead(responseStatus, {
            "Content-Type": "application/octet-stream",
          })
          .end(authorized ? vertices : undefined);
      });
    });
    const page = await open({
      url: root + documentPath,
      allowedOrigins: [foreign],
      requestRules: rules(staleSecret),
    });
    try {
      const held = await Promise.race([
        initialDependency,
        outcome(page).then((result) => {
          throw new Error(
            "Worker did not request its dependency: " + JSON.stringify(result),
          );
        }),
      ]);
      expect(requests[1].get(dependencyPath)).toEqual([
        expect.objectContaining({ auth: "Bearer " + staleSecret }),
      ]);
      await page.evaluate(
        (rules) =>
          Reflect.get(window, "tilesetPolicyMember").setRequestRules(rules),
        rules(freshSecret),
      );
      statuses.push(status);
      held.writeHead(status, staleSecret).end(staleSecret);
      expect(await outcome(page)).toEqual({ picked: true });

      expect(statuses).toEqual([status, 200]);
      expect(requests[1].get(meshPath)?.map(({ auth }) => auth)).toEqual([
        "Bearer " + staleSecret,
        "Bearer " + freshSecret,
      ]);
      const dependencyQuery =
        "?key=buffer%20value&signature=mesh%20signature&proof=";
      expect(requests[1].get(dependencyPath)).toEqual(
        [staleSecret, freshSecret].map((secret) => ({
          request: dependencyPath + dependencyQuery + secret,
          auth: "Bearer " + secret,
          cookie: undefined,
          referrer: undefined,
        })),
      );
      const diagnostics = await page.evaluate(() =>
        Reflect.get(window, "tilesetPolicyMember").diagnostics(),
      );
      expect(diagnostics.errors).toEqual([]);
      expect(JSON.stringify(diagnostics)).not.toContain(staleSecret);
      expect(JSON.stringify(diagnostics)).not.toContain(freshSecret);
    } finally {
      await page.close();
    }
  },
);

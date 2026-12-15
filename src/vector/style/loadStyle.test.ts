import { readFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  inspectStyle,
  loadStyle,
  VectorStyleError,
  type StyleSpecification,
} from "../index";

const FIXTURE_ROOT = resolve("test/fixtures/vector");

type Seen = { readonly path: string; readonly headers: IncomingHttpHeaders };
type Route = (sendReply: {
  json(sample: unknown): void;
  status(code: number, headers?: Record<string, string>): void;
}) => void | Promise<void>;
type SourceOrigin = {
  readonly origin: string;
  readonly routes: Map<string, Route>;
  readonly seen: Seen[];
  close(): Promise<void>;
};

const startServer = async (): Promise<SourceOrigin> => {
  const handlers = new Map<string, Route>();
  const visited: Seen[] = [];
  const httpServer = createServer(async (pendingRequest, reply) => {
    const href = new URL(pendingRequest.url ?? "/", "http://localhost");
    visited.push({
      path: href.pathname + href.search,
      headers: pendingRequest.headers,
    });
    const intercept = handlers.get(href.pathname);
    const sendReply = {
      json(sample: unknown) {
        reply.writeHead(200, {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
        });
        reply.end(JSON.stringify(sample));
      },
      status(code: number, headers: Record<string, string> = {}) {
        reply.writeHead(code, headers);
        reply.end();
      },
    };
    if (intercept) await intercept(sendReply);
    else if (href.pathname.startsWith("/vector/")) {
      try {
        const responseBody = await readFile(
          resolve(FIXTURE_ROOT, "." + href.pathname.slice("/vector".length)),
        );
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(responseBody);
      } catch {
        sendReply.status(404);
      }
    } else sendReply.status(404);
  });
  await new Promise<void>((done) => httpServer.listen(0, "127.0.0.1", done));
  const address = httpServer.address() as { port: number };
  return {
    origin: "http://127.0.0.1:" + address.port,
    routes: handlers,
    seen: visited,
    close: () =>
      new Promise((finished) => {
        httpServer.closeAllConnections();
        httpServer.close(() => finished());
      }),
  };
};

let first: SourceOrigin;
let second: SourceOrigin;
let third: SourceOrigin;

beforeAll(async () => {
  [first, second, third] = await Promise.all([
    startServer(),
    startServer(),
    startServer(),
  ]);
});
afterAll(async () => {
  await Promise.all([first.close(), second.close(), third.close()]);
});

const pathList = (baseOrigin: SourceOrigin) =>
  baseOrigin.seen.map(({ path: filePath }) => filePath);
const reset = () => {
  for (const baseOrigin of [first, second, third]) {
    baseOrigin.routes.clear();
    baseOrigin.seen.length = 0;
  }
};

const minimalStyle = (sources: StyleSpecification["sources"], extra = {}) =>
  ({
    version: 8,
    sources,
    layers: [
      {
        id: "water",
        type: "fill",
        source: Object.keys(sources)[0]!,
        "source-layer": "water",
      },
    ],
    ...extra,
  }) as StyleSpecification;

const loadError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (cause) {
    return cause as VectorStyleError;
  }
  throw new Error("expected style loading to fail");
};

describe("loadStyle", () => {
  it("keeps source ids that match inherited properties", async () => {
    const tiles = [first.origin + "/{z}/{x}/{y}.mvt"];
    const style = await loadStyle(
      minimalStyle({ ["__proto__"]: { type: "vector", tiles } }),
    );
    expect(Object.keys(style.sources)).toEqual(["__proto__"]);
    expect(style.sources["__proto__"]?.tiles).toEqual(tiles);
  });

  it("resolves Positron resources cleanly", async () => {
    reset();
    const mapStyle = await loadStyle(
      first.origin + "/vector/style/positron.json",
    );
    expect(mapStyle.unsupported).toEqual([]);
    expect(mapStyle.sources).toEqual({
      openmaptiles: {
        tiles: [first.origin + "/vector/{z}/{x}/{y}.mvt"],
        minzoom: 0,
        maxzoom: 14,
        scheme: "xyz",
        bounds: {
          west: -Math.PI,
          south: (-85.05113 * Math.PI) / 180,
          east: Math.PI,
          north: (85.05113 * Math.PI) / 180,
        },
        attribution: [
          { text: "Synthetic Tiles", url: "https://synthetic.invalid/" },
          { text: "© Fixture Data" },
        ],
      },
    });
    expect(mapStyle.glyphs).toBe(
      first.origin + "/vector/glyphs/{fontstack}/{range}.pbf",
    );
    expect(mapStyle.sprite).toBe(first.origin + "/vector/sprite/sprite");
    expect(mapStyle.attributions).toEqual(
      mapStyle.sources.openmaptiles!.attribution,
    );
    expect(mapStyle.layers).toHaveLength(32);
    expect(mapStyle.requestPolicy.allowedOrigins).toEqual([first.origin]);
    expect(pathList(first)).toEqual([
      "/vector/style/positron.json",
      "/vector/style/tiles.json",
    ]);
  });

  it("gives each load a separate cache revision", async () => {
    reset();
    const href = first.origin + "/vector/style/positron.json";
    const [firstItem, nextValue] = await Promise.all([
      loadStyle(href),
      loadStyle(href),
    ]);
    expect(firstItem.revision).not.toBe(nextValue.revision);
  });

  it("reports denied origins together", async () => {
    reset();
    first.routes.set("/style.json", (sendReply) =>
      sendReply.json(
        minimalStyle(
          { tiles: { type: "vector", url: second.origin + "/tiles.json" } },
          { glyphs: third.origin + "/fonts/{fontstack}/{range}.pbf" },
        ),
      ),
    );
    const cause = await loadError(loadStyle(first.origin + "/style.json"));
    expect(cause).toBeInstanceOf(VectorStyleError);
    expect(cause.kind).toBe("origin");
    expect(cause.message).toContain(second.origin);
    expect(cause.message).toContain(third.origin);
    expect(pathList(second)).toEqual([]);
    expect(pathList(third)).toEqual([]);
  });

  it("loads from allowed origins", async () => {
    reset();
    first.routes.set("/style.json", (sendReply) =>
      sendReply.json(
        minimalStyle(
          { tiles: { type: "vector", url: second.origin + "/tiles.json" } },
          { glyphs: third.origin + "/fonts/{fontstack}/{range}.pbf" },
        ),
      ),
    );
    second.routes.set("/tiles.json", (sendReply) =>
      sendReply.json({ tiles: ["{z}/{x}/{y}.pbf"], maxzoom: 9 }),
    );
    const mapStyle = await loadStyle(first.origin + "/style.json", {
      allowedOrigins: [second.origin, third.origin],
    });
    expect(mapStyle.sources.tiles!.tiles).toEqual([
      second.origin + "/{z}/{x}/{y}.pbf",
    ]);
    expect(mapStyle.sources.tiles!.maxzoom).toBe(9);
    expect(mapStyle.glyphs).toBe(
      third.origin + "/fonts/{fontstack}/{range}.pbf",
    );
  });

  it("checks TileJSON tile origins", async () => {
    reset();
    first.routes.set("/tiles.json", (sendReply) =>
      sendReply.json({ tiles: [third.origin + "/{z}/{x}/{y}.pbf"] }),
    );
    first.routes.set("/style.json", (sendReply) =>
      sendReply.json(
        minimalStyle({ tiles: { type: "vector", url: "tiles.json" } }),
      ),
    );
    const error = await loadError(loadStyle(first.origin + "/style.json"));
    expect(error.kind).toBe("origin");
    expect(error.message).toContain(third.origin);
  });

  it("can trust origins declared in the style", async () => {
    reset();
    second.routes.set("/tiles.json", (sendReply) =>
      sendReply.json({ tiles: ["{z}/{x}/{y}.pbf"] }),
    );
    const mapStyle = await loadStyle(
      minimalStyle(
        {
          tiles: { type: "vector", url: second.origin + "/tiles.json" },
          other: { type: "vector", tiles: [third.origin + "/{z}/{x}/{y}.pbf"] },
        },
        { glyphs: third.origin + "/{fontstack}/{range}.pbf" },
      ),
    );
    expect(mapStyle.requestPolicy.allowedOrigins).toEqual([
      second.origin,
      third.origin,
    ]);
    expect(pathList(third)).toEqual([]);
  });

  it("scopes request rules to one origin", async () => {
    reset();
    first.routes.set("/style.json", (sendReply) =>
      sendReply.json(
        minimalStyle({
          tiles: {
            type: "vector",
            url: second.origin + "/tiles.json?v=1&key=x",
          },
        }),
      ),
    );
    second.routes.set("/tiles.json", (sendReply) =>
      sendReply.json({ tiles: ["{z}/{x}/{y}.pbf"] }),
    );
    const mapStyle = await loadStyle(first.origin + "/style.json", {
      allowedOrigins: [second.origin],
      requestRules: {
        [second.origin]: {
          headers: { "X-Fixture": "rule" },
          query: { key: "secret" },
        },
      },
    });
    expect(pathList(second)).toEqual(["/tiles.json?v=1&key=secret"]);
    expect(second.seen[0]!.headers["x-fixture"]).toBe("rule");
    expect(first.seen[0]!.headers["x-fixture"]).toBeUndefined();
    expect(first.seen[0]!.headers.cookie).toBeUndefined();
    expect(mapStyle.requestPolicy.requestRules).toEqual({
      [second.origin]: {
        headers: { "x-fixture": "rule" },
        query: { key: "secret" },
      },
    });
  });

  it("refuses rules outside the allowlist", async () => {
    reset();
    const error = await loadError(
      loadStyle(first.origin + "/style.json", {
        requestRules: { [second.origin]: { query: { key: "secret" } } },
      }),
    );
    expect(error.kind).toBe("origin");
    expect(pathList(first)).toEqual([]);
  });

  it("rejects redirects without leaking query values", async () => {
    reset();
    first.routes.set("/style.json", (sendReply) =>
      sendReply.status(302, { location: first.origin + "/moved.json" }),
    );
    const error = await loadError(
      loadStyle(first.origin + "/style.json?token=fixture-secret"),
    );
    expect(error.kind).toBe("network");
    expect(error.message).not.toContain("fixture-secret");
    expect(pathList(first)).toEqual(["/style.json?token=fixture-secret"]);
  });

  it("reports HTTP status on failure", async () => {
    reset();
    const error = await loadError(loadStyle(first.origin + "/missing.json"));
    expect(error.kind).toBe("response");
    expect(error.status).toBe(404);
  });

  it("surfaces style validation failures", async () => {
    reset();
    const error = await loadError(
      loadStyle({
        version: 8,
        sources: {},
        layers: [{ id: "x", type: "fill", source: "missing" }],
      } as unknown as StyleSpecification),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("missing");
  });

  it("needs a base URL for relative paths", async () => {
    const error = await loadError(
      loadStyle(minimalStyle({ tiles: { type: "vector", url: "tiles.json" } })),
    );
    expect(error.kind).toBe("url");
  });

  it("stops before TileJSON and retains the abort reason", async () => {
    reset();
    const abortController = new AbortController();
    first.routes.set("/style.json", (sendReply) => {
      abortController.abort();
      sendReply.json(
        minimalStyle({ tiles: { type: "vector", url: "tiles.json" } }),
      );
    });
    const error = await loadError(
      loadStyle(first.origin + "/style.json", {
        signal: abortController.signal,
      }),
    );
    expect(error).toBe(abortController.signal.reason);
    expect((error as unknown as DOMException).name).toBe("AbortError");
    expect(pathList(first)).toEqual(["/style.json"]);
  });
});

describe("inspectStyle", () => {
  it("recognizes every Positron feature", async () => {
    reset();
    const details = await inspectStyle(
      first.origin + "/vector/style/positron.json",
    );
    expect(details.unsupported).toEqual([]);
    expect(details.layers).toHaveLength(32);
    expect(details.layers[1]).toEqual({
      id: "park",
      type: "fill",
      source: "openmaptiles",
      sourceLayer: "park",
    });
    expect(details.fonts).toEqual([
      "Synthetic Sans Bold",
      "Synthetic Sans Italic",
      "Synthetic Sans Regular",
    ]);
    expect(Object.keys(details.sources)).toEqual(["openmaptiles"]);
  });

  it("ignores unsupported properties set to defaults", async () => {
    reset();
    const details = await inspectStyle({
      version: 8,
      sources: {
        tiles: { type: "vector", tiles: [first.origin + "/{z}/{x}/{y}.pbf"] },
      },
      layers: [
        {
          id: "water",
          type: "fill",
          source: "tiles",
          "source-layer": "water",
          paint: { "fill-translate-anchor": "map", "fill-translate": [0, 0] },
        },
        {
          id: "border",
          type: "line",
          source: "tiles",
          "source-layer": "boundary",
          paint: { "line-offset": 0, "line-blur": 1 },
        },
        {
          id: "labels",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: {
            "text-field": "{name}",
            "symbol-avoid-edges": false,
            "text-pitch-alignment": "auto",
          },
          paint: { "icon-translate-anchor": "map" },
        },
      ],
    } as unknown as StyleSpecification);
    expect(details.unsupported).toEqual([
      {
        path: "layers[1].paint.line-blur",
        reason: "cannot render property line-blur",
      },
    ]);
  });

  it("limits text layout to the last source zoom", async () => {
    reset();
    const details = await inspectStyle({
      version: 8,
      sources: {
        tiles: {
          type: "vector",
          tiles: [first.origin + "/{z}/{x}/{y}.pbf"],
          maxzoom: 14,
        },
      },
      layers: [
        {
          id: "places",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: {
            "text-field": [
              "step",
              ["zoom"],
              ["get", "name:en"],
              13,
              ["get", "name"],
            ],
            "text-transform": {
              stops: [
                [12, "none"],
                [14, "uppercase"],
              ],
            },
          },
        },
        {
          id: "streets",
          type: "symbol",
          source: "tiles",
          "source-layer": "transportation_name",
          layout: {
            "text-field": ["step", ["zoom"], "", 15, ["get", "name"]],
          },
        },
      ],
    } as unknown as StyleSpecification);
    expect(details.unsupported).toEqual([
      {
        path: "layers[1].layout.text-field",
        reason: "text-field stops changing at maximum source zoom",
      },
    ]);
  });

  it("warns when filters change during overzoom", async () => {
    reset();
    const predicates: unknown[] = [
      ["step", ["zoom"], false, 15, true],
      [">=", ["zoom"], 14],
      [">", ["zoom"], 14],
      ["all", ["<", 14.5, ["zoom"]], ["has", "name"]],
      ["==", ["get", "class"], "city"],
      ["step", ["zoom"], false, 12, true],
      ["<=", ["zoom"], 15],
    ];
    const details = await inspectStyle({
      version: 8,
      sources: {
        tiles: {
          type: "vector",
          tiles: [first.origin + "/{z}/{x}/{y}.pbf"],
          maxzoom: 14,
        },
      },
      layers: [
        ...predicates.map((filter, itemIndex) => ({
          id: "l" + itemIndex,
          type: "fill",
          source: "tiles",
          "source-layer": "water",
          filter,
        })),
        {
          id: "shallow",
          type: "fill",
          source: "tiles",
          "source-layer": "water",
          maxzoom: 14,
          filter: [">", ["zoom"], 14],
        },
      ],
    } as unknown as StyleSpecification);
    expect(details.unsupported.map(({ path: filePath }) => filePath)).toEqual([
      "layers[0].filter",
      "layers[2].filter",
      "layers[3].filter",
      "layers[6].filter",
    ]);
  });

  it("reports paths for unsupported style features", async () => {
    reset();
    const details = await inspectStyle({
      version: 8,
      light: { intensity: 0.5 },
      sources: {
        tiles: {
          type: "vector",
          tiles: [first.origin + "/{z}/{x}/{y}.pbf"],
          maxzoom: 9,
        },
        dem: { type: "raster-dem", tiles: [first.origin + "/{z}/{x}/{y}.png"] },
      },
      layers: [
        {
          id: "background",
          type: "background",
          paint: { "background-pattern": "dots" },
        },
        {
          id: "buildings",
          type: "fill-extrusion",
          source: "tiles",
          "source-layer": "building",
        },
        {
          id: "roads",
          type: "line",
          source: "tiles",
          "source-layer": "transportation",
          paint: {
            "line-pattern": "arrow",
            "line-width": ["get", "width"],
            "line-color": [
              "case",
              ["boolean", ["feature-state", "hover"], false],
              "red",
              "blue",
            ],
          },
        },
        { id: "hillshade", type: "hillshade", source: "dem" },
        {
          id: "labels",
          type: "symbol",
          source: "tiles",
          "source-layer": "place",
          layout: {
            "text-field": ["step", ["zoom"], "", 10, ["get", "name"]],
            "text-variable-anchor": ["top", "bottom"],
          },
        },
      ],
    } as unknown as StyleSpecification);
    expect(details.unsupported).toEqual(
      expect.arrayContaining([
        { path: "light", reason: "scene settings override lighting" },
        { path: "sources.dem", reason: "cannot load source type raster-dem" },
        {
          path: "layers[0].paint.background-pattern",
          reason: "cannot render property background-pattern",
        },
        {
          path: "layers[1]",
          reason: "cannot draw layer type fill-extrusion",
        },
        {
          path: "layers[2].paint.line-pattern",
          reason: "cannot render property line-pattern",
        },
        {
          path: "layers[2].paint.line-width",
          reason: "per-feature line-width evaluates against an empty feature",
        },
        {
          path: "layers[2].paint.line-color",
          reason: "tiles lack feature state",
        },
        {
          path: "layers[2].paint.line-color",
          reason: "per-feature line-color evaluates against an empty feature",
        },
        { path: "layers[3]", reason: "cannot draw layer type hillshade" },
        {
          path: "layers[4].layout.text-field",
          reason: "text-field stops changing at maximum source zoom",
        },
        {
          path: "layers[4].layout.text-variable-anchor",
          reason: "cannot render property text-variable-anchor",
        },
      ]),
    );
    expect(details.unsupported).toHaveLength(11);
  });
});

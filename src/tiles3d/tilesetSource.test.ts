import { describe, expect, it, vi } from "vitest";

import { IDENTITY } from "../core/mat4";
import {
  TilesetFetchError,
  TilesetUnsupportedError,
  TilesetValidationError,
  loadTileset,
  resolveTilesetContentUri,
} from "./tilesetSource";

const box = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];

const tile = (uri = "content/root.glb", children: unknown[] = []) => ({
  boundingVolume: { box },
  geometricError: children.length === 0 ? 0 : 8,
  refine: "REPLACE",
  transform: IDENTITY,
  content: { uri },
  ...(children.length > 0 ? { children } : {}),
});

const document = () => ({
  asset: { version: "1.1" },
  geometricError: 16,
  root: tile("content/root.glb", [
    {
      ...tile("content/west.glb"),
      transform: [...IDENTITY.slice(0, 12), -1, 0, 0, 1],
    },
    {
      ...tile("content/east.gltf"),
      transform: [...IDENTITY.slice(0, 12), 1, 0, 0, 1],
    },
  ]),
});

const documentWithRootTransform = (transform: number[]) => {
  const value = document();
  value.root.transform = transform;
  return value;
};

const implicitDocument = () => ({
  asset: { version: "1.1" },
  schema: {
    classes: {
      tile: {
        properties: {
          tileBoundingBox: {
            semantic: "TILE_BOUNDING_BOX",
            type: "SCALAR",
            componentType: "FLOAT64",
            array: true,
            count: 12,
            required: true,
          },
        },
      },
    },
  },
  geometricError: 16,
  root: {
    boundingVolume: { box },
    geometricError: 16,
    refine: "REPLACE",
    transform: IDENTITY,
    content: { uri: "content/{level}/{x}/{y}.glb" },
    implicitTiling: {
      subdivisionScheme: "QUADTREE",
      subtreeLevels: 4,
      availableLevels: 12,
      subtrees: { uri: "subtrees/{level}/{x}/{y}.subtree" },
    },
  },
});

const response = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? "OK" : "Gone",
  json: vi.fn().mockResolvedValue(body),
});

describe("loadTileset", () => {
  it.each([1e-6, 1, 1e6])(
    "accepts full-rank box axes at a %i-meter scale",
    async (scale) => {
      const body = document();
      body.root.boundingVolume.box = [
        0,
        0,
        0,
        scale,
        0,
        0,
        0,
        0,
        -scale,
        0,
        scale,
        0,
      ];
      const source = await loadTileset({
        endpoint: "/tiles",
        fetch: async () => response(body),
      });
      expect(source.root.boundingVolume).toMatchObject({
        halfAxes: [scale, 0, 0, 0, 0, -scale, 0, scale, 0],
      });
      expect(source.tileById.size).toBe(3);
    },
  );

  it("inherits mixed REPLACE and ADD refinement per tile", async () => {
    const inherited = document();
    const child = inherited.root.children![0] as ReturnType<typeof tile>;
    child.refine = "ADD";
    const descendant = { ...tile("content/west-leaf.glb"), refine: undefined };
    child.children = [descendant];
    delete (inherited.root.children![1] as { refine?: string }).refine;
    const source = await loadTileset({
      endpoint: "/tiles",
      fetch: vi.fn().mockResolvedValue(response(inherited)),
    });
    expect(source.root.refine).toBe("replace");
    expect(source.root.children[0]?.refine).toBe("add");
    expect(source.root.children[0]?.children[0]?.refine).toBe("add");
    expect(source.root.children[1]?.refine).toBe("replace");
  });

  it("uses the shared affine tolerance for fixed matrix entries", async () => {
    const tolerated = documentWithRootTransform([
      1,
      0,
      0,
      0.5e-12,
      ...IDENTITY.slice(4, 15),
      1 + 0.5e-12,
    ]);
    await expect(
      loadTileset({
        endpoint: "/tiles",
        fetch: vi.fn().mockResolvedValue(response(tolerated)),
      }),
    ).resolves.toBeDefined();
  });

  it("fetches and validates the explicit hierarchy with stable IDs and authored URIs", async () => {
    const fetcher = vi.fn().mockResolvedValue(response(document()));
    const source = await loadTileset({
      endpoint: "/tileset/asset/revision/",
      fetch: fetcher,
    });

    expect(fetcher).toHaveBeenCalledWith(
      "http://localhost/tileset/asset/revision/tileset.json",
      expect.objectContaining({
        signal: undefined,
        method: "GET",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      }),
    );
    expect(source.root.id).toBe("root");
    expect([...source.tileById.keys()]).toEqual(["root", "root/0", "root/1"]);
    expect(
      [...source.tileById.values()].map((entry) => entry.contents[0]?.uri),
    ).toEqual(["content/root.glb", "content/west.glb", "content/east.gltf"]);
    expect(source.root.children.map((entry) => entry.id)).toEqual([
      "root/0",
      "root/1",
    ]);
    expect(source.root.children[0]?.worldTransform[12]).toBe(-1);
    expect(source.root.children[1]?.worldTransform[12]).toBe(1);
  });

  it("accepts contentless explicit ancestors while preserving their descendants", async () => {
    const contentless = document();
    delete (contentless.root as Partial<typeof contentless.root>).content;
    const children = contentless.root.children!;
    delete (children[0] as Record<string, unknown>).content;
    (children[0] as Record<string, unknown>).children = [
      tile("content/west-detail.glb"),
    ];

    const source = await loadTileset({
      endpoint: "/tiles",
      fetch: vi.fn().mockResolvedValue(response(contentless)),
    });

    expect(
      [...source.tileById.values()].map(({ id, contents }) => [
        id,
        contents[0]?.uri,
      ]),
    ).toEqual([
      ["root", undefined],
      ["root/0", undefined],
      ["root/0/0", "content/west-detail.glb"],
      ["root/1", "content/east.gltf"],
    ]);
  });

  it("parses an implicit quadtree root and retains strict URI templates", async () => {
    const source = await loadTileset({
      endpoint: "/tiles/revision",
      fetch: vi.fn().mockResolvedValue(response(implicitDocument())),
    });

    expect([...source.tileById.values()]).toEqual([source.root]);
    expect(source.root.contents).toEqual([]);
    expect(source.root).toMatchObject({
      id: "root",
      implicitAddress: { level: 0, x: 0, y: 0 },
      implicitTiling: {
        subdivisionScheme: "QUADTREE",
        subtreeLevels: 4,
        availableLevels: 12,
        subtreeUriTemplate: "subtrees/{level}/{x}/{y}.subtree",
        contentUriTemplate: "content/{level}/{x}/{y}.glb",
      },
    });
  });

  it("rejects implicit depths beyond the supported 32-bit address profile", async () => {
    const body = implicitDocument();
    body.root.implicitTiling.availableLevels = 32;

    await expect(
      loadTileset({
        endpoint: "/tiles/revision",
        fetch: vi.fn().mockResolvedValue(response(body)),
      }),
    ).rejects.toMatchObject({
      name: "TilesetValidationError",
      path: "root.implicitTiling.availableLevels",
    });
  });

  it.each([
    [
      "octree",
      (body: any) => {
        body.root.implicitTiling.subdivisionScheme = "OCTREE";
      },
      "TilesetUnsupportedError",
      "implicitTiling.OCTREE",
    ],
    [
      "missing y placeholder",
      (body: any) => {
        body.root.content.uri = "content/{level}/{x}/0.glb";
      },
      "TilesetValidationError",
      undefined,
    ],
    [
      "duplicate x placeholder",
      (body: any) => {
        body.root.implicitTiling.subtrees.uri =
          "subtrees/{level}/{x}/{x}/{y}.subtree";
      },
      "TilesetValidationError",
      undefined,
    ],
    [
      "absolute template",
      (body: any) => {
        body.root.content.uri = "https://bad.test/{level}/{x}/{y}.glb";
      },
      "TilesetValidationError",
      undefined,
    ],
    [
      "unsupported subtree depth",
      (body: any) => {
        body.root.implicitTiling.subtreeLevels = 5;
      },
      "TilesetValidationError",
      undefined,
    ],
  ])(
    "rejects malformed implicit profile: %s",
    async (_name, mutate, name, feature) => {
      const body = implicitDocument();
      mutate(body);
      const expected = feature ? { name, feature } : { name };
      await expect(
        loadTileset({
          endpoint: "/tiles",
          fetch: vi.fn().mockResolvedValue(response(body)),
        }),
      ).rejects.toMatchObject(expected);
    },
  );

  it("reports transport, status, and malformed JSON as typed fetch errors", async () => {
    const networkFailure = loadTileset({
      endpoint: "/tiles?token=fixture-root-secret",
      fetch: vi.fn().mockRejectedValue(new TypeError("fixture-root-secret")),
    });
    await expect(networkFailure).rejects.toBeInstanceOf(TilesetFetchError);
    await expect(networkFailure).rejects.toThrow(
      "failed to fetch 3D Tiles source: network request failed",
    );

    await expect(
      loadTileset({
        endpoint: "/tiles",
        fetch: vi.fn().mockResolvedValue(response({}, 410)),
      }),
    ).rejects.toMatchObject({ name: "TilesetFetchError", status: 410 });

    const badJson = response({});
    badJson.json.mockRejectedValue(new SyntaxError("bad json"));
    await expect(
      loadTileset({
        endpoint: "/tiles",
        fetch: vi.fn().mockResolvedValue(badJson),
      }),
    ).rejects.toBeInstanceOf(TilesetFetchError);
  });

  it.each([
    ["missing asset", { ...document(), asset: undefined }, "asset"],
    [
      "wrong version",
      { ...document(), asset: { version: "2.0" } },
      "asset.version",
    ],
    [
      "missing tileset error",
      { ...document(), geometricError: undefined },
      "geometricError",
    ],
    ["missing root", { ...document(), root: undefined }, "root"],
    [
      "null content",
      { ...document(), root: { ...tile(), content: null } },
      "root.content",
    ],
    [
      "missing URI",
      { ...document(), root: { ...tile(), content: {} } },
      "root.content.uri",
    ],
    [
      "missing refinement",
      { ...document(), root: { ...tile(), refine: undefined } },
      "root.refine",
    ],
    [
      "wrong refinement",
      { ...document(), root: { ...tile(), refine: "invalid" } },
      "root.refine",
    ],
    [
      "negative error",
      { ...document(), root: { ...tile(), geometricError: -1 } },
      "root.geometricError",
    ],
    [
      "nonnumeric error",
      { ...document(), root: { ...tile(), geometricError: "8" } },
      "root.geometricError",
    ],
    [
      "nonfinite transform",
      {
        ...document(),
        root: { ...tile(), transform: [...IDENTITY.slice(0, 15), Infinity] },
      },
      "root.transform",
    ],
    [
      "non-affine transform",
      documentWithRootTransform([1, 0, 0, 1, ...IDENTITY.slice(4)]),
      "root.transform",
    ],
    [
      "short box",
      {
        ...document(),
        root: { ...tile(), boundingVolume: { box: box.slice(0, 11) } },
      },
      "root.boundingVolume.box",
    ],
    [
      "degenerate box",
      {
        ...document(),
        root: {
          ...tile(),
          boundingVolume: { box: [...box.slice(0, 9), 0, 0, 0] },
        },
      },
      "root.boundingVolume.box",
    ],
    [
      "negative sphere radius",
      {
        ...document(),
        root: { ...tile(), boundingVolume: { sphere: [0, 0, 0, -1] } },
      },
      "root.boundingVolume.sphere[3]",
    ],
    [
      "reversed region latitudes",
      {
        ...document(),
        root: { ...tile(), boundingVolume: { region: [0, 1, 0, 0, 0, 0] } },
      },
      "root.boundingVolume.region",
    ],
    [
      "bad children",
      { ...document(), root: { ...tile(), children: {} } },
      "root.children",
    ],
  ])("rejects invalid documents: %s", async (_name, body, path) => {
    await expect(
      loadTileset({
        endpoint: "/tiles",
        fetch: vi.fn().mockResolvedValue(response(body)),
      }),
    ).rejects.toMatchObject({ name: "TilesetValidationError", path });
  });

  it("normalizes 1.0 content.url and permits references without a glTF suffix", async () => {
    const { content: _content, ...root } = tile();
    const source = await loadTileset({
      endpoint: "/tiles",
      fetch: vi.fn().mockResolvedValue(
        response({
          ...document(),
          asset: { version: "1.0", gltfUpAxis: "Z" },
          root: { ...root, content: { url: "nested" } },
        }),
      ),
    });
    expect(source.asset).toMatchObject({ version: "1.0", gltfUpAxis: "Z" });
    expect(source.root.contents).toEqual([
      { uri: "nested", path: "root.content.url" },
    ]);
  });

  it("rejects content.url on 1.1 tilesets", async () => {
    await expect(
      loadTileset({
        endpoint: "/tiles",
        fetch: vi.fn().mockResolvedValue(
          response({
            ...document(),
            root: { ...tile(), content: { url: "root.glb" } },
          }),
        ),
      }),
    ).rejects.toMatchObject({
      name: "TilesetUnsupportedError",
      feature: "content.url",
    });
  });

  it("rejects simultaneous content and contents", async () => {
    await expect(
      loadTileset({
        endpoint: "/tiles",
        fetch: vi.fn().mockResolvedValue(
          response({
            ...document(),
            root: { ...tile(), contents: [{ uri: "child" }] },
          }),
        ),
      }),
    ).rejects.toMatchObject({ name: "TilesetValidationError", path: "root" });
  });

  it("preserves the typed error hierarchy", () => {
    expect(new TilesetUnsupportedError("x", "root.x")).toBeInstanceOf(Error);
    expect(new TilesetValidationError("root.x", "bad")).toBeInstanceOf(Error);
  });
});

describe("resolveTilesetContentUri", () => {
  it.each([
    ["content/a.glb", "/tiles/rev/content/a.glb"],
    ["safe%20name.glb", "/tiles/rev/safe%20name.glb"],
    ["nested/safe%20name.glb", "/tiles/rev/nested/safe%20name.glb"],
    ["nested/./a.gltf", "/tiles/rev/nested/a.gltf"],
  ])("resolves safe same-root references", (uri, expected) => {
    expect(resolveTilesetContentUri("/tiles/rev/", uri)).toBe(expected);
  });

  it.each([
    "https://example.test/a.glb",
    "file:a.glb",
    "//example.test/a.glb",
    "/absolute/a.glb",
    "C:/absolute/a.glb",
    "../escape.glb",
    "nested/../../escape.glb",
    "%2e%2e/escape.glb",
    "%252e%252e/escape.glb",
    "nested%2f..%2fescape.glb",
    "https%3a%2f%2fexample.test%2fa.glb",
    "nested\\escape.glb",
    "a.glb?remote=https://example.test",
    "a.glb#fragment",
  ])("rejects unsafe URI %s", (uri) => {
    expect(() => resolveTilesetContentUri("/tiles/rev", uri)).toThrow(
      TilesetValidationError,
    );
  });
});

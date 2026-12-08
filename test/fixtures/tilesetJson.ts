import { gzipSync } from "node:zlib";

type Vec3 = readonly [number, number, number];
type Color = Vec3;

export const translate = (x: number, y: number, z: number, scale = 1) => [
  scale,
  0,
  0,
  0,
  0,
  scale,
  0,
  0,
  0,
  0,
  scale,
  0,
  x,
  y,
  z,
  1,
];
const sphere = (center: Vec3, radius: number) => ({
  sphere: [...center, radius],
});
const origin = [0, 0, 0] as const;
const red = [1, 0, 0] as const;
const green = [0, 1, 0] as const;
const blue = [0, 0, 1] as const;
const yellow = [1, 1, 0] as const;
const cyan = [0, 1, 1] as const;
const magenta = [1, 0, 1] as const;

function markerGlb(
  [x, y, z]: Vec3,
  color: Color,
  upAxis: "Y" | "Z" = "Y",
  size = 1,
) {
  const triangle: Vec3[] = [
    [x - 0.28 * size, y - 0.23 * size, z],
    [x + 0.28 * size, y - 0.23 * size, z],
    [x, y + 0.31 * size, z],
  ];
  const vertices = triangle.map(([a, b, c]) =>
    upAxis === "Z" ? [a, b, c] : [a, c, -b],
  );
  const positions = Float32Array.from(vertices.flat());
  const bytes = Buffer.from(positions.buffer);
  const extent = (op: (...coords: number[]) => number) =>
    [0, 1, 2].map((axis) => op(...vertices.map((vertex) => vertex[axis]!)));
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [
      {
        doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [...color, 1] },
        extensions: { KHR_materials_unlit: {} },
      },
    ],
    extensionsUsed: ["KHR_materials_unlit"],
    extensionsRequired: ["KHR_materials_unlit"],
    buffers: [{ byteLength: bytes.length }],
    bufferViews: [{ buffer: 0, byteLength: bytes.length, target: 34962 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: extent(Math.min),
        max: extent(Math.max),
      },
    ],
  };
  const json = Buffer.from(JSON.stringify(gltf));
  const jsonEnd = 20 + Math.ceil(json.length / 4) * 4;
  const output = Buffer.alloc(jsonEnd + 8 + bytes.length, 0x20);
  output.write("glTF", 0, "ascii");
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(output.length, 8);
  output.writeUInt32LE(jsonEnd - 20, 12);
  output.write("JSON", 16, "ascii");
  json.copy(output, 20);
  output.writeUInt32LE(bytes.length, jsonEnd);
  output.writeUInt32LE(0x004e4942, jsonEnd + 4);
  bytes.copy(output, jsonEnd + 8);
  return output;
}

export type JsonFixture = {
  readonly kind: "json" | "binary";
  readonly body: string | Buffer;
};

const document = (
  root: object,
  asset: { version: string; gltfUpAxis?: "Z" } = { version: "1.1" },
  geometricError = 5,
): JsonFixture => ({
  kind: "json",
  body: JSON.stringify({
    asset,
    geometricError,
    root,
    ...(asset.version === "1.0"
      ? {
          extensionsUsed: ["3DTILES_content_gltf"],
          extensionsRequired: ["3DTILES_content_gltf"],
        }
      : {}),
  }),
});

const mesh = (
  center: Vec3,
  color: Color,
  axis?: "Y" | "Z",
  size?: number,
): JsonFixture => ({
  kind: "binary",
  body: markerGlb(center, color, axis, size),
});

const leaf = (center: Vec3, uri: string) => ({
  boundingVolume: sphere(center, 0.4),
  geometricError: 0,
  content: { uri },
});

export const multiple = {
  url: "/formats/multiple/tileset.json",
  left: [-1.05, 0, 0] as const,
  right: [1.05, 0, 0] as const,
  distant: [6.8, 0, 0] as const,
  distantUri: "/formats/multiple/distant.glb",
};

export const additive = {
  url: "/formats/additive/tileset.json",
  ancestorUri: "/formats/additive/ancestor.glb",
  ancestor: [-1.85, -0.56, 0] as const,
  addParent: [-0.9, 0.55, 0] as const,
  addLeaf: [-0.08, -0.55, 0] as const,
  replaceParent: [0.86, 0.55, 0] as const,
  replacement: [1.75, -0.55, 0] as const,
};

export const external = {
  url: "/formats/external/tileset.json",
  documentUri: "/formats/external/child/document?level=outer",
  coarseUri: "/formats/external/child/coarse.glb?level=outer",
  fineUri: "/formats/shared/fine.mesh?texture=standard&level=outer",
  placement: translate(0.25, -0.25, 0),
  marker: [1.25, 0.1, 0.4] as const,
};

export const tilesetJsonFixtures = (): Map<string, JsonFixture> => {
  const { left, right, distant } = multiple;
  return new Map([
    [
      multiple.url,
      document({
        boundingVolume: sphere([2.5, 0, 0], 5.5),
        geometricError: 0,
        refine: "REPLACE",
        contents: [
          { uri: "left?quality=compact", boundingVolume: sphere(left, 0.4) },
          { uri: "right.model", boundingVolume: sphere(right, 0.4) },
          { uri: "distant.glb", boundingVolume: sphere(distant, 0.4) },
        ],
      }),
    ],
    ["/formats/multiple/left?quality=compact", mesh(left, red)],
    ["/formats/multiple/right.model", mesh(right, green)],
    [multiple.distantUri, mesh(distant, blue)],
    [
      additive.url,
      document({
        boundingVolume: sphere(origin, 3.1),
        geometricError: 3.2,
        refine: "ADD",
        content: { uri: "ancestor.glb" },
        children: [
          {
            boundingVolume: sphere([-0.49, 0, 0], 1.25),
            geometricError: 1.1,
            content: { uri: "add-parent.glb" },
            children: [leaf(additive.addLeaf, "add-leaf.glb")],
          },
          {
            boundingVolume: sphere([1.35, 0, 0], 1.25),
            geometricError: 1.1,
            refine: "REPLACE",
            content: { uri: "replace-parent.glb" },
            children: [leaf(additive.replacement, "replacement.glb")],
          },
        ],
      }),
    ],
    [additive.ancestorUri, mesh(additive.ancestor, red, "Y", 1.6)],
    ["/formats/additive/add-parent.glb", mesh(additive.addParent, cyan)],
    ["/formats/additive/add-leaf.glb", mesh(additive.addLeaf, green)],
    [
      "/formats/additive/replace-parent.glb",
      mesh(additive.replaceParent, magenta),
    ],
    ["/formats/additive/replacement.glb", mesh(additive.replacement, yellow)],
    [
      external.url,
      document(
        {
          boundingVolume: sphere(origin, 4),
          geometricError: 4,
          refine: "REPLACE",
          transform: translate(-0.5, 0, 0),
          children: [
            {
              boundingVolume: sphere([0.5, 0.35, 0.4], 1),
              viewerRequestVolume: sphere([0.5, 0, 4], 0.7),
              geometricError: 2,
              transform: translate(1, 0, 0),
              content: { url: "child/document?level=outer" },
            },
          ],
        },
        { version: "1.0" },
      ),
    ],
    [
      external.documentUri,
      document(
        {
          boundingVolume: sphere(origin, 0.44),
          geometricError: 0.7,
          refine: "REPLACE",
          transform: translate(0.5, 0.35, 0.4, 2),
          content: { url: "coarse.glb" },
          children: [
            {
              boundingVolume: sphere(origin, 0.4),
              geometricError: 0,
              content: { url: "../../shared/fine.mesh?texture=standard" },
            },
          ],
        },
        { version: "1.0", gltfUpAxis: "Z" },
        0.7,
      ),
    ],
    [external.coarseUri, mesh(origin, red, "Z")],
    [external.fineUri, mesh(origin, green, "Z")],
  ]);
};

export const compressed = {
  url: "/formats/gzip/tileset.json",
  content: "/formats/gzip/model.glb",
  marker: [0, 0.35, 0] as const,
};

export const externalCycle = {
  url: "/formats/cycle/tileset.json",
  nested: "/formats/cycle/nested.json",
};
const externalDepth = 16;
const depthPath = (depth: number) => "/formats/depth/" + depth + ".json";
export const deepExternal = {
  url: depthPath(0),
  firstOverLimit: depthPath(externalDepth + 1),
  next: depthPath(externalDepth + 2),
  depth: externalDepth,
};

export const tilesetBoundaryFixtures = (): Map<string, JsonFixture> => {
  const externalRoot = (uri: string) => ({
    boundingVolume: sphere(origin, 2),
    geometricError: 1,
    refine: "REPLACE",
    content: { uri },
  });
  const fixtures = new Map<string, JsonFixture>([
    [
      compressed.url,
      document({
        refine: "REPLACE",
        ...leaf(compressed.marker, "model.glb"),
      }),
    ],
    [
      compressed.content,
      {
        kind: "binary",
        body: gzipSync(markerGlb(compressed.marker, red)),
      },
    ],
    [externalCycle.url, document(externalRoot("nested.json"))],
    [
      externalCycle.nested,
      document({
        boundingVolume: sphere(origin, 2),
        geometricError: 1,
        refine: "REPLACE",
        children: [leaf(origin, "tileset.json")],
      }),
    ],
  ]);
  for (let depth = 0; depth <= externalDepth + 2; depth += 1) {
    fixtures.set(depthPath(depth), document(externalRoot(depth + 1 + ".json")));
  }
  return fixtures;
};

const broadPrefix = "/formats/broad-replacement/";
const broadChildren = 32;
const markerSpacing = 12;
const branchMarker = (branch: number): Vec3 => [
  branch * markerSpacing,
  0.31,
  0,
];
const branchDocument = (branch: number) => branch + "/tileset.json";
const branchModel = (branch: number) => branch + "/marker.glb";
const panBranch = 13;

export const broadReplacement = {
  url: broadPrefix + "tileset.json",
  first: {
    marker: branchMarker(0),
    document: broadPrefix + branchDocument(0),
    model: broadPrefix + branchModel(0),
  },
  panned: {
    marker: branchMarker(panBranch),
    document: broadPrefix + branchDocument(panBranch),
    model: broadPrefix + branchModel(panBranch),
  },
};

function addReplacementBranch(
  fixtures: Map<string, JsonFixture>,
  prefix: string,
  index: number,
  marker: Vec3,
  color: Color,
) {
  fixtures.set(
    prefix + branchDocument(index),
    document({
      refine: "REPLACE",
      ...leaf(marker, "marker.glb"),
    }),
  );
  fixtures.set(prefix + branchModel(index), mesh(marker, color));
}

export const broadReplacementFixtures = (): Map<string, JsonFixture> => {
  const span = (broadChildren - 1) * markerSpacing;
  const branches = Array.from({ length: broadChildren }, (_, index) =>
    leaf(branchMarker(index), branchDocument(index)),
  );
  const fixtures = new Map<string, JsonFixture>([
    [
      broadReplacement.url,
      document(
        {
          boundingVolume: sphere([span / 2, 0, 0], span / 2 + 1),
          geometricError: 10,
          refine: "REPLACE",
          children: branches,
        },
        { version: "1.1" },
        10,
      ),
    ],
  ]);
  for (let index = 0; index < broadChildren; index += 1) {
    const marker = branchMarker(index);
    addReplacementBranch(
      fixtures,
      broadPrefix,
      index,
      marker,
      index === 0 ? green : blue,
    );
  }
  return fixtures;
};

const groupedPrefix = "/formats/grouped-replacement/";
const groupSpacing = 20;
const groupChildren = 6;
const groupedMarker = (group: number, leafIndex: number): Vec3 => [
  group * groupSpacing + (leafIndex - (groupChildren - 1) / 2) * 1.05,
  0.31,
  0,
];
const groupRequestPaths = (group: number): string[] =>
  Array.from({ length: groupChildren }, (_, leafIndex) => {
    const index = group * groupChildren + leafIndex;
    return [
      groupedPrefix + branchDocument(index),
      groupedPrefix + branchModel(index),
    ];
  }).flat();
const pannedGroup = 2;

export const groupedReplacement = {
  url: groupedPrefix + "tileset.json",
  first: { marker: groupedMarker(0, 2), paths: groupRequestPaths(0) },
  panned: {
    center: pannedGroup * groupSpacing,
    marker: groupedMarker(pannedGroup, 2),
    paths: groupRequestPaths(pannedGroup),
  },
};

export const groupedReplacementFixtures = (): Map<string, JsonFixture> => {
  const fixtures = new Map<string, JsonFixture>();
  const children = Array.from({ length: 4 }, (_, group) => ({
    boundingVolume: sphere([groupSpacing * group, 0, 0], 3.1),
    geometricError: 3,
    children: Array.from({ length: groupChildren }, (_, leafIndex) => {
      const index = group * groupChildren + leafIndex;
      const marker = groupedMarker(group, leafIndex);
      addReplacementBranch(
        fixtures,
        groupedPrefix,
        index,
        marker,
        group === 0 ? green : blue,
      );
      return leaf(marker, branchDocument(index));
    }),
  }));
  fixtures.set(
    groupedReplacement.url,
    document(
      {
        boundingVolume: sphere([30, 0, 0], 34),
        geometricError: 10,
        refine: "REPLACE",
        children,
      },
      { version: "1.1" },
      10,
    ),
  );
  return fixtures;
};

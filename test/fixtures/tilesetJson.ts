import { gzipSync } from "node:zlib";

import { gaussianGlb } from "./gaussianGlb";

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

export function markerGlb(
  [x, y, z]: Vec3,
  color: Color,
  upAxis: "Y" | "Z" = "Y",
  size = 1,
  options?: { readonly cesiumRtc?: Vec3; readonly alignment?: 4 | 8 },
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
    ...(options?.cesiumRtc
      ? { extensions: { CESIUM_RTC: { center: options.cesiumRtc } } }
      : {}),
    extensionsUsed: [
      "KHR_materials_unlit",
      ...(options?.cesiumRtc ? ["CESIUM_RTC"] : []),
    ],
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
  return fixtureBinaryGlb(gltf, bytes, options?.alignment);
}

function fixtureBinaryGlb(gltf: object, bytes: Buffer, alignment?: 4 | 8) {
  const json = Buffer.from(JSON.stringify(gltf));
  let jsonEnd = 20 + Math.ceil(json.length / 4) * 4;
  if (alignment === 8 && (jsonEnd + 8 + bytes.length) % 8 !== 0) jsonEnd += 4;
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

export const failedAdditive = {
  missing: "/formats/failed-add/missing.json",
  transparent: "/formats/failed-add/transparent.json",
  marker: origin,
};

export const extensionlessRoot = {
  url: "/formats/exact-root/42?fixture=active",
  marker: origin,
};

export const fixedSubtree = {
  url: "/formats/fixed-subtree/tileset.json",
  tooManyLevels: "/formats/fixed-subtree/multiple.json",
  subtree: "/formats/fixed-subtree/root.subtree",
  marker: origin,
};

export const roundedRegion = {
  url: "/formats/rounded-region/tileset.json",
  marker: origin,
};

export const flatBounds = {
  url: "/formats/flat/tileset.json",
  marker: origin,
};

export const tilesetJsonFixtures = (): Map<string, JsonFixture> => {
  const { left, right, distant } = multiple;
  const failedAncestor = (uri: string) =>
    document({
      boundingVolume: sphere(origin, 3),
      geometricError: 80,
      refine: "ADD",
      content: { uri },
      children: [leaf(failedAdditive.marker, "child.glb")],
    });
  return new Map([
    [failedAdditive.missing, failedAncestor("missing.glb")],
    [failedAdditive.transparent, failedAncestor("/point-alpha/rgba.pnts")],
    ["/formats/failed-add/child.glb", mesh(failedAdditive.marker, green)],
    [
      flatBounds.url,
      document({
        boundingVolume: { box: [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 0] },
        geometricError: 0,
        refine: "REPLACE",
        content: { uri: "marker.glb" },
      }),
    ],
    ["/formats/flat/marker.glb", mesh(flatBounds.marker, green)],
    ...[fixedSubtree.url, fixedSubtree.tooManyLevels].map(
      (url) =>
        [
          url,
          document({
            boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
            geometricError: 0,
            refine: "REPLACE",
            content: { uri: "tiles/{level}/{x}/{y}.glb" },
            implicitTiling: {
              subdivisionScheme: "QUADTREE",
              subtreeLevels: 1,
              availableLevels: url === fixedSubtree.url ? 1 : 2,
              subtrees: { uri: "root.subtree" },
            },
          }),
        ] as const,
    ),
    [
      fixedSubtree.subtree,
      {
        kind: "json",
        body: JSON.stringify({
          tileAvailability: { constant: 1 },
          contentAvailability: [{ constant: 1 }],
          childSubtreeAvailability: { constant: 0 },
        }),
      },
    ],
    ["/formats/fixed-subtree/tiles/0/0/0.glb", mesh(origin, green)],
    [
      extensionlessRoot.url,
      document({
        ...leaf(extensionlessRoot.marker, "marker.glb"),
        refine: "REPLACE",
      }),
    ],
    [
      "/formats/exact-root/marker.glb?fixture=active",
      mesh(extensionlessRoot.marker, green),
    ],
    [
      roundedRegion.url,
      document({
        boundingVolume: {
          region: [
            -3.14159265359, -1.5707963268, 3.14159265359, 1.5707963268, 0, 100,
          ],
        },
        geometricError: 0,
        refine: "REPLACE",
        content: { uri: "marker.glb" },
      }),
    ],
    ["/formats/rounded-region/marker.glb", mesh(roundedRegion.marker, green)],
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

const paddedJson = (
  value: object,
  bodyStart: number,
  alignment: 1 | 4 | 8,
): Buffer => {
  const bytes = Buffer.from(JSON.stringify(value));
  const length =
    Math.ceil((bodyStart + bytes.byteLength) / alignment) * alignment -
    bodyStart;
  const padded = Buffer.alloc(length, 0x20);
  bytes.copy(padded);
  return padded;
};

export function batchedTile(
  glb: Buffer,
  feature: Record<string, unknown> | Buffer = { BATCH_LENGTH: 0 },
  featureBinary = Buffer.alloc(0),
  batch?: Record<string, unknown>,
  batchBinary = Buffer.alloc(0),
  alignment: 1 | 4 | 8 = 8,
): Buffer {
  const featureJson = Buffer.isBuffer(feature)
    ? feature
    : paddedJson(feature, 28, alignment);
  const batchJson = batch
    ? paddedJson(
        batch,
        28 + featureJson.length + featureBinary.length,
        alignment,
      )
    : Buffer.alloc(0);
  const header = Buffer.alloc(28);
  header.write("b3dm", 0, "ascii");
  header.writeUInt32LE(1, 4);
  const sections = [featureJson, featureBinary, batchJson, batchBinary, glb];
  header.writeUInt32LE(
    28 + sections.reduce((sum, section) => sum + section.length, 0),
    8,
  );
  for (let index = 0; index < 4; index += 1)
    header.writeUInt32LE(sections[index]!.length, 12 + index * 4);
  return Buffer.concat([header, ...sections]);
}

const compositeTile = (tiles: readonly Buffer[]): Buffer => {
  const header = Buffer.alloc(16);
  header.write("cmpt", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(
    16 + tiles.reduce((sum, child) => sum + child.length, 0),
    8,
  );
  header.writeUInt32LE(tiles.length, 12);
  return Buffer.concat([header, ...tiles]);
};

const oldBatchedTile = (glb: Buffer, length: 20 | 24): Buffer => {
  const header = Buffer.alloc(length);
  header.write("b3dm", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(length + glb.length, 8);
  return Buffer.concat([header, glb]);
};

const markerTile = (
  color: Color,
  center: Vec3 = origin,
  geometryOffset: Vec3 = origin,
) =>
  batchedTile(markerGlb(geometryOffset, color, "Z", 1, { alignment: 8 }), {
    BATCH_LENGTH: 0,
    RTC_CENTER: center,
  });

export const legacyContent = {
  rtc: "/formats/batched/tileset.json",
  composite: "/formats/composite/tileset.json",
  fourByte: "/formats/batched-four-byte/tileset.json",
  unpadded: "/formats/batched-unpadded/tileset.json",
  noFeatureBytes: "/formats/batched-no-feature-bytes/tileset.json",
  emptyFeature: "/formats/batched-empty-feature/tileset.json",
  unpaddedComposite: "/formats/composite-unpadded/tileset.json",
  unpaddedSibling: [0.8, 0, 0] as const,
  rtcHit: [0.025, 1.1, 0.45] as const,
  near: [0, 0, 0] as const,
  far: [16_777_216, 0, 0] as const,
  malformed: [
    {
      name: "truncated batched header",
      url: "/formats/truncated-batched/tileset.json",
      reason: /b3dm.*header|header.*b3dm/i,
      path: "root.content.uri",
      error: "TilesetValidationError",
    },
    {
      name: "20-byte batched header",
      url: "/formats/legacy20/tileset.json",
      reason: /20-byte.*header/i,
      path: "root.content.uri",
      error: "TilesetUnsupportedError",
    },
    {
      name: "24-byte batched header",
      url: "/formats/legacy24/tileset.json",
      reason: /24-byte.*header/i,
      path: "root.content.uri",
      error: "TilesetUnsupportedError",
    },
    {
      name: "version 1 embedded GLB",
      url: "/formats/embedded-v1/tileset.json",
      reason: /GLB.*version 1/i,
      path: "root.content.uri",
      error: "TilesetUnsupportedError",
    },
    {
      name: "inconsistent batch property binary span",
      url: "/formats/batch-overflow/tileset.json",
      reason: /batch table.*binary/i,
      path: "root.content.uri.batchTable",
      error: "TilesetValidationError",
    },
    {
      name: "composite child beyond enclosing bytes",
      url: "/formats/cmpt-overflow/tileset.json",
      reason: /child.*length|child.*bounds/i,
      path: "root.content.uri.contents[1]",
      error: "TilesetValidationError",
    },
    {
      name: "impossible composite child count",
      url: "/formats/cmpt-count/tileset.json",
      reason: /child count/i,
      path: "root.content.uri",
      error: "TilesetValidationError",
    },
  ],
} as const;

export const legacyTileFixtures = (): ReadonlyMap<string, JsonFixture> => {
  const out = new Map<string, JsonFixture>();
  const put = (endpoint: string, body: Buffer, root: object = {}) => {
    const dir = endpoint.slice(0, endpoint.lastIndexOf("/") + 1);
    out.set(
      endpoint,
      document(
        {
          boundingVolume: sphere(origin, 3),
          geometricError: 0,
          refine: "REPLACE",
          content: { uri: "tile" },
          ...root,
        },
        { version: "1.0", gltfUpAxis: "Z" },
      ),
    );
    out.set(dir + "tile", { kind: "binary", body });
  };
  const floatCenter = new Float32Array([0.375, 0.375, 0.25]);
  const featureBinary = Buffer.alloc(16);
  for (let index = 0; index < floatCenter.length; index += 1)
    featureBinary.writeFloatLE(floatCenter[index]!, index * 4);
  put(
    legacyContent.rtc,
    batchedTile(
      markerGlb([0.25, 0.125, 0.25], red, "Y", 1, {
        cesiumRtc: [0.175, -0.2, 0.1],
        alignment: 8,
      }),
      { BATCH_LENGTH: 0, RTC_CENTER: { byteOffset: 0 } },
      featureBinary,
    ),
    {
      transform: [
        0, 1.25, 0, 0, -1.25, 0, 0, 0, 0, 0, 1.25, 0, 0.4, 0.1, -0.3, 1,
      ],
    },
  );
  out.set(
    legacyContent.rtc,
    document(
      {
        boundingVolume: sphere(origin, 3),
        geometricError: 0,
        refine: "REPLACE",
        content: { url: "tile" },
        transform: [
          0, 1.25, 0, 0, -1.25, 0, 0, 0, 0, 0, 1.25, 0, 0.4, 0.1, -0.3, 1,
        ],
      },
      { version: "1.0" },
    ),
  );
  put(
    legacyContent.composite,
    compositeTile([
      markerTile(red),
      compositeTile([markerTile(blue, legacyContent.far)]),
    ]),
    { boundingVolume: sphere([8_388_608, 0, 0], 8_388_610) },
  );
  put(
    legacyContent.fourByte,
    batchedTile(
      markerGlb(origin, green, "Z"),
      { BATCH_LENGTH: 0, extras: "x" },
      Buffer.alloc(0),
      undefined,
      Buffer.alloc(0),
      4,
    ),
  );
  const greenGlb = markerGlb(origin, green, "Z");
  const unpadded = batchedTile(
    greenGlb,
    { BATCH_LENGTH: 0 },
    Buffer.alloc(0),
    undefined,
    Buffer.alloc(0),
    1,
  );
  put(legacyContent.unpadded, unpadded);
  put(legacyContent.noFeatureBytes, batchedTile(greenGlb, Buffer.alloc(0)));
  put(legacyContent.emptyFeature, batchedTile(greenGlb, {}));
  put(
    legacyContent.unpaddedComposite,
    compositeTile([
      unpadded,
      markerTile(blue, origin, legacyContent.unpaddedSibling),
    ]),
  );
  const glb = markerGlb(origin, red, "Z", 1, { alignment: 8 });
  const embeddedV1 = Buffer.from(glb);
  embeddedV1.writeUInt32LE(1, 4);
  const truncated = markerTile(red).subarray(0, 16);
  truncated.writeUInt32LE(truncated.length, 8);
  const badChild = markerTile(blue);
  badChild.writeUInt32LE(badChild.length + 8, 8);
  const badCount = compositeTile([markerTile(red)]);
  badCount.writeUInt32LE(0xffffffff, 12);
  const bodies = [
    truncated,
    oldBatchedTile(glb, 20),
    oldBatchedTile(glb, 24),
    batchedTile(embeddedV1),
    batchedTile(
      glb,
      { BATCH_LENGTH: 1 },
      Buffer.alloc(0),
      { height: { byteOffset: 32, componentType: "FLOAT", type: "SCALAR" } },
      Buffer.alloc(8),
    ),
    compositeTile([markerTile(red), badChild]),
    badCount,
  ];
  for (const [index, fixture] of legacyContent.malformed.entries())
    put(fixture.url, bodies[index]!);
  return out;
};

export function terrainFootprintFixture(
  kind: "mesh" | "splat",
): ReadonlyMap<string, JsonFixture> {
  if (kind === "mesh") return terrainCoverageFixture();
  const root = {
    boundingVolume: sphere([-25, 0, 4], 32),
    geometricError: 0,
    refine: "REPLACE",
    content: { uri: "splats.glb" },
  };
  const extension = "KHR_gaussian_splatting:";
  const glb = gaussianGlb({
    mutate(_json, arrays) {
      // Two ground splats at 4 m and a faint floater 16 m above them.
      arrays.get("POSITION")!.set([-25, 4, 0, -23.5, 4, 0, -6, 20, 0]);
      arrays
        .get(extension + "SCALE")!
        .set([1.7, 0.2, 1.7, 1.7, 0.2, 1.7, 1.7, 0.2, 1.7]);
      arrays.get(extension + "OPACITY")!.set([0.98, 0.98, 0.2]);
      const colors = arrays.get(extension + "SH_DEGREE_0_COEF_0")!;
      for (let channel = 0; channel < colors.length; channel++) {
        const value = channel % 3 === 0 ? 1 : 0;
        colors[channel] = (value - 0.5) / 0.2820947917738781;
      }
    },
  });
  return new Map([
    ["tileset.json", document(root, { version: "1.1" }, 0)],
    ["splats.glb", { kind: "binary", body: Buffer.from(glb) }],
  ]);
}

export function terrainSplatFieldFixture(): ReadonlyMap<string, JsonFixture> {
  const side = 25;
  const interval = 0.5;
  const ground = Array.from({ length: side * side }, (_, itemIndex) => [
    -25 + ((itemIndex % side) - (side - 1) / 2) * interval,
    4,
    (Math.floor(itemIndex / side) - (side - 1) / 2) * interval,
  ]);
  const vertexPositions = [...ground, [375, 4, -400]];
  const rootNode = {
    boundingVolume: sphere([175, 200, 4], 300),
    geometricError: 0,
    refine: "REPLACE",
    content: { uri: "splats.glb" },
  };
  const extensionData = "KHR_gaussian_splatting:";
  const modelBytes = gaussianGlb({
    count: vertexPositions.length,
    mutate(_json, components) {
      components.get("POSITION")!.set(vertexPositions.flat());
      components
        .get(extensionData + "SCALE")!
        .set(vertexPositions.flatMap(() => [0.2, 0.05, 0.2]));
      components.get(extensionData + "OPACITY")!.fill(0.98);
      const palette = components.get(extensionData + "SH_DEGREE_0_COEF_0")!;
      for (let component = 0; component < palette.length; component++) {
        const sample = component % 3 === 0 ? 1 : 0;
        palette[component] = (sample - 0.5) / 0.2820947917738781;
      }
    },
  });
  return new Map([
    ["tileset.json", document(rootNode, { version: "1.1" }, 0)],
    ["splats.glb", { kind: "binary", body: Buffer.from(modelBytes) }],
  ]);
}

export function terrainOpacityFixture(): ReadonlyMap<string, JsonFixture> {
  const markers = [
    { x: -20, z: -8, alpha: 1 },
    { x: 0, z: 8, alpha: 1 },
    { x: 20, z: 8, alpha: 0.5 },
  ];
  const triangles = markers.map(({ x, z }) => [
    [x - 7, z, 6],
    [x + 7, z, 6],
    [x, z, -8],
  ]);
  const bytes = Buffer.from(Float32Array.from(triangles.flat(2)).buffer);
  const glb = fixtureBinaryGlb(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: markers.map((_, index) => ({
            attributes: { POSITION: index },
            material: index,
          })),
        },
      ],
      materials: markers.map(({ alpha }) => ({
        doubleSided: true,
        alphaMode: alpha === 1 ? "OPAQUE" : "BLEND",
        pbrMetallicRoughness: { baseColorFactor: [...red, alpha] },
        extensions: { KHR_materials_unlit: {} },
      })),
      extensionsUsed: ["KHR_materials_unlit"],
      extensionsRequired: ["KHR_materials_unlit"],
      buffers: [{ byteLength: bytes.length }],
      bufferViews: markers.map((_, index) => ({
        buffer: 0,
        byteOffset: index * 36,
        byteLength: 36,
        target: 34962,
      })),
      accessors: markers.map(({ x, z }, index) => ({
        bufferView: index,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [x - 7, z, -8],
        max: [x + 7, z, 6],
      })),
    },
    bytes,
  );
  return new Map([
    [
      "tileset.json",
      document(
        {
          boundingVolume: sphere([0, 0, 0], 32),
          geometricError: 0,
          refine: "REPLACE",
          content: { uri: "opacity.glb" },
        },
        { version: "1.1" },
        0,
      ),
    ],
    ["opacity.glb", { kind: "binary", body: glb }],
  ]);
}

export function terrainCoverageFixture(): ReadonlyMap<string, JsonFixture> {
  const root = {
    boundingVolume: sphere([-25, 0, -12], 44),
    geometricError: 0,
    refine: "REPLACE",
    content: { uri: "below.glb" },
  };
  return new Map([
    ["tileset.json", document(root, { version: "1.1" }, 0)],
    [
      "below.glb",
      { kind: "binary", body: markerGlb([-25, 0, -12], red, "Y", 100) },
    ],
  ]);
}

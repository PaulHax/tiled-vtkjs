import {
  enuBasis,
  geodeticFromDegrees,
  geodeticToEcef,
} from "../../../src/core/ellipsoid";
import { gaussianGlb } from "../../../test/fixtures/gaussianGlb";

const mesh = (height: number) => {
  const roof = new Float32Array([
    25,
    height,
    30,
    95,
    height,
    30,
    25,
    height,
    -30,
    95,
    height,
    30,
    95,
    height,
    -30,
    25,
    height,
    -30,
  ]);
  return {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [
      {
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [1, 0.58, 0.13, 1],
          metallicFactor: 0,
        },
      },
    ],
    buffers: [
      {
        uri: `data:application/octet-stream;base64,${Buffer.from(roof.buffer).toString("base64")}`,
        byteLength: roof.byteLength,
      },
    ],
    bufferViews: [{ buffer: 0, byteLength: roof.byteLength, target: 34962 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 6,
        type: "VEC3",
        min: [25, height, -30],
        max: [95, height, 30],
      },
    ],
  };
};

export const globeAssets = (
  site = geodeticFromDegrees(-122.473, 37.803, 32.39),
): ReadonlyMap<string, Buffer> => {
  const { east, north, up } = enuBasis(site.longitude, site.latitude);
  const transform = [
    ...east,
    0,
    ...north,
    0,
    ...up,
    0,
    ...geodeticToEcef(site),
    1,
  ];
  const files = new Map<string, Buffer>();
  const json = (path: string, data: unknown) => {
    files.set(path, Buffer.from(JSON.stringify(data)));
  };
  json("/globe-assets/mesh/tileset.json", {
    asset: { version: "1.1" },
    geometricError: 64,
    root: {
      transform,
      refine: "REPLACE",
      geometricError: 64,
      boundingVolume: { sphere: [60, 0, 28, 53] },
      content: { uri: "overview.gltf" },
      children: [
        {
          geometricError: 0,
          boundingVolume: { sphere: [60, 0, 28, 53] },
          content: { uri: "roof.gltf" },
        },
      ],
    },
  });
  json("/globe-assets/mesh/overview.gltf", mesh(18));
  json("/globe-assets/mesh/roof.gltf", mesh(35));

  json("/globe-assets/splats/tileset.json", {
    asset: { version: "1.1" },
    geometricError: 0,
    root: {
      transform,
      refine: "REPLACE",
      geometricError: 0,
      boundingVolume: { sphere: [0, 60, 28, 35] },
      content: { uri: "cluster.glb" },
    },
  });
  files.set(
    "/globe-assets/splats/cluster.glb",
    Buffer.from(
      gaussianGlb({
        mutate(_document, arrays) {
          arrays.get("POSITION")!.set([-16, 24, -54, 0, 34, -68, 16, 24, -54]);
          arrays.get("KHR_gaussian_splatting:SCALE")!.fill(8);
          arrays.get("KHR_gaussian_splatting:OPACITY")!.fill(0.92);
          arrays
            .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
            .set([-1, 1.2, 1.5, -1, 1.5, 0.9, -1, 1.1, 1.5]);
        },
      }),
    ),
  );

  const pointCount = 25;
  const origin = [6378137, -2000000, 1000000];
  const points = Buffer.alloc(40 + pointCount * 15);
  points.write("PCT1", 0, "ascii");
  points.writeUInt32LE(pointCount, 4);
  points.writeUInt32LE(1, 8);
  origin.forEach((value, i) => points.writeDoubleLE(value, 16 + i * 8));
  for (let i = 0; i < pointCount; i += 1) {
    points.writeFloatLE(((i % 5) - 2) * 10, 40 + i * 12);
    points.writeFloatLE((Math.floor(i / 5) - 2) * 10, 44 + i * 12);
    points.set([246, 46, 152], 40 + pointCount * 12 + i * 3);
  }
  json("/globe-assets/points/hierarchy/0-0-0-0.json", {
    nodes: {
      "0-0-0-0": {
        pointCount,
        spacing: 10,
        page: null,
        children: [],
        bounds: {
          min: [6378117, -2000020, 1000000],
          max: [6378157, -1999980, 1000000],
        },
      },
    },
  });
  files.set("/globe-assets/points/tile/0-0-0-0.bin", points);
  return files;
};
